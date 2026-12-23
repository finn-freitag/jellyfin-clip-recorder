/* Clip Recorder: page of the "Clips" library, with the clip player and editor. */

const TICKS = 10000000; // per second
const MIN_LENGTH = 0.1;
const WINDOW_MARGIN = 0.03;

let ctx;

/** Fills the (empty) page with the list of clips. */
export async function show(page, context) {
    ctx = context;
    if (!document.querySelector('#clipsCss')) {
        const link = Object.assign(document.createElement('link'), { id: 'clipsCss', rel: 'stylesheet', href: `${ctx.webFiles}clips.css${ctx.version}` });
        const loaded = new Promise(resolve => { link.onload = link.onerror = resolve; });
        document.head.appendChild(link);
        await loaded;
    }
    if (!apiClient()?.isLoggedIn()) {
        location.hash = '#/login?url=%2Fclips';
        return;
    }
    if (page.isConnected) await new ClipsPage(page).load();
}

/* ---------- helpers ---------- */

const apiClient = () => ctx.ServerConnections.currentApiClient();
const url = (path, query) => apiClient().getUrl('ClipRecorder/' + path, query);
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const lengthOf = clip => (clip.EndTicks - clip.StartTicks) / TICKS;

function request(type, path, body) {
    return apiClient().ajax({
        type,
        url: url(path),
        ...(type !== 'DELETE' && { dataType: 'json' }),
        ...(body && { contentType: 'application/json', data: JSON.stringify(body) })
    });
}

async function showError(err, message) {
    console.error('[ClipRecorder]', message, err);
    const problem = await err?.json?.().catch(() => null);
    ctx.toast(problem?.detail || message);
}

/** 3723.45 -> "1:02:03" or, with decimals, "1:02:03.4" */
function formatTime(seconds, decimals = 0) {
    const factor = 10 ** decimals;
    const total = Math.floor(seconds * factor + 0.001) / factor;
    const h = Math.floor(total / 3600);
    const m = Math.floor(total / 60) % 60;
    const s = (total % 60).toFixed(decimals).padStart(decimals ? 3 + decimals : 2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Date and time as recorded, no matter which time zone the browser is in now. */
function formatDate(clip) {
    const [, y, mo, d, h, mi] = clip.Created.match(/(\d+)-(\d+)-(\d+)T(\d+):(\d+)/);
    return new Date(y, mo - 1, d, h, mi).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

/** Creates an element from trusted HTML. Texts from the server are only ever set as textContent. */
function html(markup) {
    const template = document.createElement('template');
    template.innerHTML = markup.trim();
    return template.content.firstElementChild;
}

const icon = name => `<span class="material-icons ${name}" aria-hidden="true"></span>`;

async function deleteClips(clips) {
    try {
        await ctx.confirm({
            title: clips.length === 1 ? 'Delete clip' : `Delete ${clips.length} clips`,
            text: 'The movie itself is not changed. This cannot be undone.',
            confirmText: 'Delete',
            primary: 'delete'
        });
    } catch {
        return false;
    }
    try {
        for (const clip of clips) await request('DELETE', `Clips/${clip.Id}`);
    } catch (err) {
        await showError(err, 'Not all clips could be deleted');
    }
    return true;
}

/** Lets the server create the file(s), shows the progress and starts the download. */
async function exportClips(clips) {
    let job;
    try {
        job = await request('POST', 'Exports', { ClipIds: clips.map(c => c.Id) });
    } catch (err) {
        await showError(err, 'The export could not be started');
        return;
    }

    const box = html(`
        <div class="clipsExport" role="status">
            <div><span></span><progress max="1"></progress></div>
            <button type="button" class="clipsIcon" title="Cancel export" aria-label="Cancel export">${icon('close')}</button>
        </div>`);
    let cancelled = false;
    box.querySelector('button').onclick = () => {
        cancelled = true;
        box.remove();
        request('DELETE', `Exports/${job.Id}`).catch(err => console.warn('[ClipRecorder] could not cancel', err));
    };
    // Several exports at the same time are stacked.
    const others = document.querySelectorAll('.clipsExport').length;
    box.style.marginBottom = `${others * 5}em`;
    document.body.appendChild(box);

    try {
        while (job.State === 'Running') {
            const current = Math.min(job.Total, Math.floor(job.Progress * job.Total) + 1);
            box.querySelector('span').textContent = job.Total === 1 ? 'Exporting clip…' : `Exporting clip ${current} of ${job.Total}…`;
            box.querySelector('progress').value = job.Progress;
            await new Promise(resolve => setTimeout(resolve, 700));
            if (cancelled) return;
            job = await request('GET', `Exports/${job.Id}`);
        }
        if (cancelled) return;
        if (job.State !== 'Done') throw new Error('export failed on the server');

        const link = document.createElement('a');
        link.href = url(`Exports/${job.Id}/File`, { ApiKey: apiClient().accessToken() });
        link.download = job.FileName;
        document.body.appendChild(link);
        link.click();
        link.remove();

        const missing = clips.length - job.Total + job.Failed;
        if (missing) ctx.toast(`${missing} of ${clips.length} clips could not be exported`);
    } catch (err) {
        if (!cancelled) await showError(err, 'The export failed, see the server log');
    } finally {
        box.remove();
    }
}

/* ---------- list of clips ---------- */

class ClipsPage {
    constructor(page) {
        this.page = page;
        this.clips = [];
        this.selected = new Set();
        this.root = html('<div class="clipsRoot padded-left padded-right"><div class="clipsBar"></div><div class="clipsGrid"></div></div>');
        page.querySelector('.clipsRoot')?.remove();
        page.appendChild(this.root);

        this.onHashChange = () => {
            if (page.isConnected) this.openFromUrl();
            else this.dispose();
        };
        window.addEventListener('hashchange', this.onHashChange);
        // The page can also be left without a hashchange event, by links inside of the app.
        this.onViewShow = e => {
            if (e.target !== page) this.dispose();
        };
        document.addEventListener('viewshow', this.onViewShow);
    }

    dispose() {
        window.removeEventListener('hashchange', this.onHashChange);
        document.removeEventListener('viewshow', this.onViewShow);
        this.player?.close();
        this.player = null;
    }

    async load() {
        try {
            [this.clips, this.status] = await Promise.all([request('GET', 'Clips'), request('GET', 'Status')]);
        } catch (err) {
            await showError(err, 'The clips could not be loaded');
            return;
        }
        this.render();
        this.openFromUrl();
    }

    /** The opened clip is part of the address (#/clips?clip=...), so the back button closes it. */
    openFromUrl() {
        const id = new URLSearchParams(location.hash.split('?')[1]).get('clip');
        if (this.player?.clip.Id === id) return;
        this.player?.close();
        this.player = null;
        const clip = id && this.clips.find(c => c.Id === id);
        if (clip) this.player = new ClipPlayer(clip, this);
    }

    openClip(clip) {
        if (!clip.Available) {
            ctx.toast('The movie of this clip is no longer in the library');
            return;
        }
        this.openedHere = true;
        location.hash = `${ctx.route}?clip=${clip.Id}`;
    }

    closeClip() {
        if (this.openedHere) {
            this.openedHere = false;
            history.back();
        } else {
            location.replace(ctx.route);
        }
    }

    update(clip) {
        this.clips = this.clips.map(c => (c.Id === clip.Id ? clip : c));
        this.render();
    }

    remove(clips) {
        this.clips = this.clips.filter(c => !clips.includes(c));
        clips.forEach(c => this.selected.delete(c.Id));
        this.render();
    }

    render() {
        this.root.classList.toggle('clipsSelecting', this.selected.size > 0);
        this.renderBar();

        const grid = this.root.querySelector('.clipsGrid');
        grid.replaceChildren(...this.clips.map(clip => this.createCard(clip)));
        this.root.querySelector('.clipsEmpty')?.remove();
        if (!this.clips.length) {
            const empty = html(`<div class="clipsEmpty">${icon('movie_filter')}<p></p></div>`);
            empty.querySelector('p').textContent = this.status.CanRecord
                ? `No clips yet. Play a movie and press ${this.status.ShortcutKey.toUpperCase()} or the record button to start and stop recording a clip.`
                : 'No clips yet.';
            this.root.appendChild(empty);
        }
    }

    renderBar() {
        const bar = this.root.querySelector('.clipsBar');
        const chosen = this.clips.filter(c => this.selected.has(c.Id));
        const button = (name, label, onClick, { primary, disabled } = {}) => {
            const el = html(`<button type="button" class="clipsButton">${icon(name)}<span></span></button>`);
            el.lastElementChild.textContent = label;
            el.classList.toggle('primary', !!primary);
            el.disabled = !!disabled;
            el.onclick = onClick;
            return el;
        };
        const count = html('<div class="clipsCount" aria-live="polite"></div>');
        if (!chosen.length) {
            count.textContent = this.clips.length ? `${this.clips.length} ${this.clips.length === 1 ? 'clip' : 'clips'}` : '';
            bar.replaceChildren(count);
            if (this.clips.length > 1) bar.append(button('done_all', 'Select all', () => this.selectAll()));
            return;
        }

        count.textContent = `${chosen.length} selected`;
        const deletable = chosen.filter(c => c.CanEdit);
        bar.replaceChildren(
            count,
            button('file_download', chosen.length === 1 ? 'Export' : 'Export all as ZIP', () => exportClips(chosen),
                { primary: true, disabled: !chosen.some(c => c.Available) }),
            button('delete', 'Delete', async () => {
                if (await deleteClips(deletable)) await this.reload();
            }, { disabled: deletable.length !== chosen.length }),
            ...(chosen.length < this.clips.length ? [button('done_all', 'Select all', () => this.selectAll())] : []),
            button('close', 'Clear selection', () => {
                this.selected.clear();
                this.render();
            })
        );
    }

    async reload() {
        this.selected.clear();
        await this.load();
    }

    selectAll() {
        this.clips.forEach(c => this.selected.add(c.Id));
        this.render();
    }

    toggleSelection(clip, card) {
        const selected = !this.selected.has(clip.Id);
        this.selected[selected ? 'add' : 'delete'](clip.Id);
        this.updateCard(card, selected);
        this.root.classList.toggle('clipsSelecting', this.selected.size > 0);
        this.renderBar();
    }

    updateCard(card, selected) {
        card.classList.toggle('selected', selected);
        const check = card.querySelector('.clipCheck');
        check.setAttribute('aria-checked', selected);
        check.firstElementChild.className = `material-icons ${selected ? 'check_circle' : 'radio_button_unchecked'}`;
    }

    createCard(clip) {
        const card = html(`
            <div class="clipCard">
                <button type="button" class="clipCheck" role="checkbox" aria-label="Select clip">${icon('radio_button_unchecked')}</button>
                <button type="button" class="clipOpen">
                    <div class="clipThumb">${icon('movie')}<span class="clipLength"></span></div>
                </button>
                <div class="clipInfo">
                    <div class="clipText"><div class="clipTitle"></div><div class="clipMeta"></div></div>
                    <button type="button" class="clipsIcon clipExport" title="Export as MP4" aria-label="Export as MP4">${icon('file_download')}</button>
                </div>
            </div>`);
        const open = card.querySelector('.clipOpen');
        card.querySelector('.clipLength').textContent = formatTime(Math.max(1, Math.round(lengthOf(clip))));
        card.querySelector('.clipTitle').textContent = clip.Title;
        card.querySelector('.clipTitle').title = clip.Title;
        card.querySelector('.clipMeta').textContent = clip.Available
            ? `${formatDate(clip)} · at ${formatTime(clip.StartTicks / TICKS)}`
            : 'Movie no longer available';
        open.setAttribute('aria-label', `${clip.Title}, ${formatTime(clip.StartTicks / TICKS)}`);
        open.onclick = () => (this.selected.size ? this.toggleSelection(clip, card) : this.openClip(clip));
        card.querySelector('.clipCheck').onclick = () => this.toggleSelection(clip, card);

        const exportButton = card.querySelector('.clipExport');
        exportButton.disabled = !clip.Available;
        exportButton.onclick = () => exportClips([clip]);

        if (clip.Available) {
            const img = new Image();
            img.loading = 'lazy';
            img.alt = '';
            img.onerror = () => img.remove();
            img.src = url(`Clips/${clip.Id}/Thumbnail`, { t: clip.StartTicks, ApiKey: apiClient().accessToken() });
            card.querySelector('.clipLength').before(img);
        }
        this.updateCard(card, this.selected.has(clip.Id));
        return card;
    }
}

/* ---------- stream of the original movie ---------- */

/** Plays the original movie in a video element. This doesn't use the player of Jellyfin on purpose: it would
    report the playback, which changes the resume position and watched state of the movie. */
class MovieStream {
    constructor(video, clip, onError) {
        this.video = video;
        this.clip = clip;
        this.onError = onError;
    }

    async load(position, allowDirectPlay = true) {
        const api = apiClient();
        const player = ctx.playbackManager.getPlayers().find(p => p.id === 'htmlvideoplayer');
        const profile = await player.getDeviceProfile({ Id: this.clip.ItemId, MediaType: 'Video', Type: 'Movie' });
        const info = await api.ajax({
            type: 'POST',
            url: api.getUrl(`Items/${this.clip.ItemId}/PlaybackInfo`, { UserId: api.getCurrentUserId() }),
            contentType: 'application/json',
            dataType: 'json',
            data: JSON.stringify({
                DeviceProfile: profile,
                MediaSourceId: this.clip.MediaSourceId,
                AudioStreamIndex: this.clip.AudioStreamIndex,
                SubtitleStreamIndex: -1,
                EnableDirectPlay: allowDirectPlay,
                EnableDirectStream: allowDirectPlay
            })
        });
        const source = info.MediaSources?.[0];
        if (this.closed) return;
        if (!source) throw new Error(info.ErrorCode || 'no media source');

        this.video.onerror = () => {
            if (this.closed) return;
            this.release();
            // The browser can't play the file after all: let the server convert it.
            const retry = allowDirectPlay ? this.load(this.video.currentTime || position, false) : Promise.reject(this.video.error);
            retry.catch(this.onError);
        };

        if (allowDirectPlay && source.SupportsDirectPlay) {
            this.video.src = api.getUrl(`Videos/${this.clip.ItemId}/stream`, {
                Static: true, mediaSourceId: source.Id, deviceId: api.deviceId(), Tag: source.ETag, ApiKey: api.accessToken()
            });
        } else if (source.TranscodingUrl) {
            this.playSessionId = info.PlaySessionId;
            // The server stops converting if nothing is requested for a while.
            this.ping = setInterval(() => {
                api.ajax({ type: 'POST', url: api.getUrl('Sessions/Playing/Ping', { playSessionId: this.playSessionId }) }).catch(() => {});
            }, 20000);
            await this.loadHls(api.getUrl(source.TranscodingUrl), position);
        } else {
            throw new Error('the movie can not be played in this browser');
        }
        if (this.closed) return;
        this.video.addEventListener('loadedmetadata', () => { this.video.currentTime = position; }, { once: true });
    }

    async loadHls(src, position) {
        if (!window.Hls) {
            await new Promise((resolve, reject) => {
                const script = document.createElement('script');
                script.src = `${ctx.webFiles}hls.light.min.js${ctx.version}`;
                script.onload = resolve;
                script.onerror = reject;
                document.head.appendChild(script);
            });
        }
        if (this.closed) return;
        if (!window.Hls.isSupported()) {
            this.video.src = src; // Safari on iOS
            return;
        }
        this.hls = new window.Hls({ startPosition: position, maxBufferLength: 20, manifestLoadingTimeOut: 30000, fragLoadingTimeOut: 60000 });
        this.hls.on(window.Hls.Events.ERROR, (_, data) => {
            if (data.fatal && !this.closed) this.onError(data.error || new Error(data.details));
        });
        this.hls.loadSource(src);
        this.hls.attachMedia(this.video);
    }

    release() {
        clearInterval(this.ping);
        this.hls?.destroy();
        this.hls = null;
        if (this.playSessionId) {
            const api = apiClient();
            api.ajax({
                type: 'DELETE',
                url: api.getUrl('Videos/ActiveEncodings', { deviceId: api.deviceId(), playSessionId: this.playSessionId })
            }).catch(err => console.warn('[ClipRecorder] could not stop the transcoding', err));
            this.playSessionId = null;
        }
    }

    close() {
        this.closed = true;
        this.video.onerror = null;
        this.video.pause();
        this.release();
        this.video.removeAttribute('src');
        this.video.load();
    }
}

/* ---------- player and editor ---------- */

class ClipPlayer {
    constructor(clip, page) {
        this.clip = clip;
        this.page = page;
        this.editing = false;
        this.resetBounds();

        this.el = html(`
            <div class="clipPlayer" role="dialog" aria-modal="true" aria-label="Clip" tabindex="-1">
                <header>
                    <button type="button" class="clipsIcon" data-do="back" title="Back" aria-label="Back">${icon('arrow_back')}</button>
                    <div class="clipText"><div class="clipTitle"></div><div class="clipMeta"></div></div>
                    <button type="button" class="clipsButton" data-do="edit" data-view>${icon('edit')}Edit</button>
                    <button type="button" class="clipsButton" data-do="export" data-view>${icon('file_download')}Export</button>
                    <button type="button" class="clipsButton" data-do="delete" data-view>${icon('delete')}Delete</button>
                    <button type="button" class="clipsButton" data-do="cancel" data-edit>Cancel</button>
                    <button type="button" class="clipsButton primary" data-do="save" data-edit>${icon('check')}Save</button>
                </header>
                <div class="clipStage"><video playsinline></video><div class="clipMessage">Loading…</div></div>
                <footer>
                    <div class="clipTrack"><div class="clipPlayed"></div></div>
                    <div class="clipEditor">
                        <div class="clipZoomTrack">
                            <div class="clipTicks"></div>
                            <div class="clipRange"></div>
                            <div class="clipHead"></div>
                            <div class="clipHandle begin" role="slider" tabindex="0" aria-label="Begin of the clip"></div>
                            <div class="clipHandle end" role="slider" tabindex="0" aria-label="End of the clip"></div>
                        </div>
                        <div class="clipOverview" title="Whole movie"><div class="clipMark"></div><div class="clipWindow"></div></div>
                        <div class="clipEditRow">
                            <div class="clipEditGroup">Begin
                                <button type="button" class="clipsIcon" data-do="begin-" title="0.1 seconds earlier" aria-label="Begin 0.1 seconds earlier">${icon('remove')}</button>
                                <b class="beginTime"></b>
                                <button type="button" class="clipsIcon" data-do="begin+" title="0.1 seconds later" aria-label="Begin 0.1 seconds later">${icon('add')}</button>
                                <button type="button" class="clipsButton" data-do="beginHere" title="Begin at the current position (I)">Set here</button>
                            </div>
                            <div class="clipEditGroup">Zoom
                                <button type="button" class="clipsIcon" data-do="zoomOut" title="Zoom out" aria-label="Zoom out">${icon('zoom_out')}</button>
                                <button type="button" class="clipsIcon" data-do="zoomIn" title="Zoom in" aria-label="Zoom in">${icon('zoom_in')}</button>
                                <button type="button" class="clipsButton" data-do="zoomClip" title="Show the clip">Clip</button>
                                <button type="button" class="clipsButton" data-do="zoomAll" title="Show the whole movie">Movie</button>
                            </div>
                            <div class="clipEditGroup">End
                                <button type="button" class="clipsIcon" data-do="end-" title="0.1 seconds earlier" aria-label="End 0.1 seconds earlier">${icon('remove')}</button>
                                <b class="endTime"></b>
                                <button type="button" class="clipsIcon" data-do="end+" title="0.1 seconds later" aria-label="End 0.1 seconds later">${icon('add')}</button>
                                <button type="button" class="clipsButton" data-do="endHere" title="End at the current position (O)">Set here</button>
                            </div>
                        </div>
                    </div>
                    <div class="clipControls">
                        <button type="button" class="clipsIcon" data-do="play" title="Play/Pause (Space)" aria-label="Play or pause">${icon('play_arrow')}</button>
                        <span class="clipTime"></span>
                        <span class="spacer"></span>
                        <button type="button" class="clipsIcon" data-do="mute" title="Mute (M)" aria-label="Mute">${icon('volume_up')}</button>
                        <input type="range" min="0" max="1" step="0.01" aria-label="Volume">
                        <button type="button" class="clipsIcon" data-do="fullscreen" title="Fullscreen (F)" aria-label="Fullscreen">${icon('fullscreen')}</button>
                    </div>
                </footer>
            </div>`);
        const $ = selector => this.el.querySelector(selector);
        this.$ = $;
        this.video = $('video');
        this.message = $('.clipMessage');
        $('.clipTitle').textContent = clip.Title;
        this.el.querySelectorAll('[data-do]').forEach(b => { b.onclick = () => this.do(b.dataset.do); });
        $('.clipStage').onclick = () => this.do('play');
        $('input').value = this.video.volume;
        $('input').oninput = e => {
            this.video.volume = e.target.value;
            this.video.muted = false;
        };
        this.video.onvolumechange = () => {
            const off = this.video.muted || !this.video.volume;
            $('[data-do=mute] .material-icons').className = `material-icons ${off ? 'volume_off' : 'volume_up'}`;
        };
        this.video.onplay = this.video.onpause = () => {
            $('[data-do=play] .material-icons').className = `material-icons ${this.video.paused ? 'play_arrow' : 'pause'}`;
        };
        this.video.onwaiting = () => { this.message.textContent = 'Loading…'; };
        this.video.onplaying = this.video.onseeked = () => {
            this.message.textContent = '';
            // Continue with the newest position of a drag, positions in between are skipped.
            if (this.pendingSeek !== undefined) {
                const position = this.pendingSeek;
                this.pendingSeek = undefined;
                this.seek(position);
            }
        };

        this.setUpDragging();
        this.onKeyDown = e => this.handleKey(e);
        window.addEventListener('keydown', this.onKeyDown, true);
        document.body.appendChild(this.el);
        this.el.focus();
        this.setEditing(false);

        this.stream = new MovieStream(this.video, clip, err => {
            console.error('[ClipRecorder] playback failed', err);
            this.message.textContent = 'This clip can not be played here. Exporting it still works.';
        });
        this.stream.load(this.begin).then(
            () => this.video.play().catch(() => { this.message.textContent = ''; }), // autoplay may be blocked
            this.stream.onError
        );

        const frame = () => {
            this.onFrame();
            this.frame = requestAnimationFrame(frame);
        };
        frame();
    }

    close() {
        cancelAnimationFrame(this.frame);
        window.removeEventListener('keydown', this.onKeyDown, true);
        this.stream.close();
        this.el.remove();
    }

    resetBounds() {
        this.begin = this.clip.StartTicks / TICKS;
        this.end = this.clip.EndTicks / TICKS;
        this.duration = Math.max(this.clip.RunTimeTicks / TICKS, this.end);
        this.maxLength = this.page.status.MaxClipMinutes * 60;
    }

    /* playback */

    get position() {
        return this.pendingSeek ?? this.video.currentTime;
    }

    seek(position) {
        position = clamp(position, 0, this.duration);
        this.lastPosition = position;
        if (this.video.seeking) this.pendingSeek = position;
        else this.video.currentTime = position;
    }

    onFrame() {
        const now = this.position;
        // Stop at the end of the clip. In the editor it's possible to play on from behind the end.
        if (!this.video.paused && !this.drag && this.lastPosition < this.end && now >= this.end) {
            this.video.pause();
            this.seek(this.end);
        }
        this.lastPosition = now;

        if (this.editing) {
            this.$('.clipHead').style.left = this.toPercent(now);
            this.$('.clipTime').textContent = `${formatTime(now, 1)} / ${formatTime(this.duration)} · clip length ${formatTime(this.end - this.begin, 1)}`;
        } else {
            const length = this.end - this.begin;
            const played = clamp(now - this.begin, 0, length);
            this.$('.clipPlayed').style.width = `${played / length * 100}%`;
            this.$('.clipTime').textContent = `${formatTime(played)} / ${formatTime(length)}`;
        }
    }

    togglePlay() {
        if (!this.video.paused) {
            this.video.pause();
            return;
        }
        const now = this.position;
        const atEnd = Math.abs(now - this.end) < 0.05;
        if (atEnd || (!this.editing && (now < this.begin || now > this.end))) this.seek(this.begin);
        this.video.play().catch(err => console.warn('[ClipRecorder] play', err));
    }

    /* actions */

    async do(action) {
        switch (action) {
            case 'back': this.page.closeClip(); break;
            case 'edit': this.setEditing(true); break;
            case 'cancel':
                this.resetBounds();
                this.setEditing(false);
                break;
            case 'save': await this.save(); break;
            case 'export': await exportClips([this.clip]); break;
            case 'delete':
                this.video.pause();
                if (await deleteClips([this.clip])) {
                    this.page.remove([this.clip]);
                    this.page.closeClip();
                }
                break;
            case 'play': this.togglePlay(); break;
            case 'mute': this.video.muted = !this.video.muted; break;
            case 'fullscreen':
                if (document.fullscreenElement) await document.exitFullscreen();
                else await this.el.requestFullscreen?.();
                break;
            case 'begin-': this.setBegin(this.begin - 0.1, true); break;
            case 'begin+': this.setBegin(this.begin + 0.1, true); break;
            case 'end-': this.setEnd(this.end - 0.1, true); break;
            case 'end+': this.setEnd(this.end + 0.1, true); break;
            case 'beginHere': this.setHere(true); break;
            case 'endHere': this.setHere(false); break;
            case 'zoomIn': this.zoom(0.5); break;
            case 'zoomOut': this.zoom(2); break;
            case 'zoomClip': this.zoomToClip(); break;
            case 'zoomAll': this.setWindow(0, Infinity); break;
        }
    }

    handleKey(e) {
        // A dialog of Jellyfin (delete?) is open on top.
        if (document.querySelector('.dialogContainer')) return;
        // Keep the shortcuts of the page below from reacting.
        e.stopPropagation();
        if (e.ctrlKey || e.altKey || e.metaKey) return;

        const handle = e.target.closest?.('.clipHandle');
        const step = (e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0) * (e.shiftKey ? 1 : 0.1);
        if (handle && step) {
            e.preventDefault();
            if (handle.classList.contains('begin')) this.setBegin(this.begin + step, true);
            else this.setEnd(this.end + step, true);
            return;
        }

        const onControl = e.target.closest?.('button, input');
        const actions = { ' ': 'play', k: 'play', m: 'mute', f: 'fullscreen', ...(this.editing && { i: 'beginHere', o: 'endHere' }) };
        const action = e.key === 'Escape' ? (this.editing ? 'cancel' : 'back') : actions[e.key.toLowerCase()];
        if (action && !(onControl && e.key === ' ')) {
            e.preventDefault();
            this.do(action);
        } else if (step && !e.target.closest?.('input')) {
            e.preventDefault();
            const [min, max] = this.editing ? [0, this.duration] : [this.begin, this.end];
            this.seek(clamp(this.position + step * 10, min, max));
        }
    }

    setEditing(editing) {
        this.editing = editing;
        this.el.classList.toggle('editing', editing);
        this.el.querySelectorAll('[data-view]').forEach(b => { b.hidden = editing; b.style.display = editing ? 'none' : ''; });
        this.el.querySelectorAll('[data-edit]').forEach(b => { b.style.display = editing ? '' : 'none'; });
        if (!this.clip.CanEdit) this.el.querySelectorAll('[data-do=edit], [data-do=delete]').forEach(b => { b.style.display = 'none'; });
        this.$('header .clipMeta').textContent = editing
            ? 'Drag the begin and end markers, or play the movie and use "Set here"'
            : `${formatDate(this.clip)} · ${formatTime(this.begin)} – ${formatTime(this.end)}`;
        if (editing) {
            this.video.pause();
            this.zoomToClip();
        } else if (this.stream && (this.position < this.begin || this.position > this.end)) {
            this.seek(this.begin);
        }
    }

    async save() {
        const button = this.$('[data-do=save]');
        button.disabled = true;
        try {
            this.clip = await request('POST', `Clips/${this.clip.Id}`, {
                StartTicks: Math.round(this.begin * TICKS),
                EndTicks: Math.round(this.end * TICKS)
            });
            this.page.update(this.clip);
            this.resetBounds();
            this.setEditing(false);
            ctx.toast('Clip saved');
        } catch (err) {
            await showError(err, 'The clip could not be saved');
        } finally {
            button.disabled = false;
        }
    }

    /* editing */

    setBegin(value, showFrame) {
        this.begin = clamp(value, Math.max(0, this.end - this.maxLength), this.end - MIN_LENGTH);
        this.hintMaximum(value < this.begin && this.begin > 0);
        if (showFrame) this.showPosition(this.begin);
        this.drawEditor();
    }

    setEnd(value, showFrame) {
        this.end = clamp(value, this.begin + MIN_LENGTH, Math.min(this.duration, this.begin + this.maxLength));
        this.hintMaximum(value > this.end && this.end < this.duration);
        if (showFrame) this.showPosition(this.end);
        this.drawEditor();
    }

    /** Moves a marker to the current position. If that is on the other side of the other marker, both move. */
    setHere(isBegin) {
        const now = this.position;
        const length = this.end - this.begin;
        if (isBegin && now >= this.end - MIN_LENGTH) this.end = Math.min(this.duration, now + length);
        if (!isBegin && now <= this.begin + MIN_LENGTH) this.begin = Math.max(0, now - length);
        if (isBegin) this.setBegin(now);
        else this.setEnd(now);
    }

    hintMaximum(reached) {
        if (reached && !this.maximumHinted) ctx.toast(`A clip can be ${this.page.status.MaxClipMinutes} minutes long at most`);
        this.maximumHinted = reached;
    }

    showPosition(position) {
        this.video.pause();
        this.seek(position);
    }

    /** Sets the part of the movie that is visible in the timeline. */
    setWindow(start, length) {
        this.windowLength = this.clampWindowLength(length);
        // A small margin around the movie, so the markers are also visible at its very begin and end.
        const margin = this.windowLength * WINDOW_MARGIN;
        this.windowStart = clamp(start, -margin, this.duration + margin - this.windowLength);
        this.drawEditor();
    }

    clampWindowLength(length) {
        const max = this.duration / (1 - 2 * WINDOW_MARGIN);
        return clamp(length, Math.min(2, max), max);
    }

    zoom(factor, center = this.windowStart + this.windowLength / 2) {
        const length = this.clampWindowLength(this.windowLength * factor);
        this.setWindow(center - (center - this.windowStart) * length / this.windowLength, length);
    }

    zoomToClip() {
        const length = this.end - this.begin;
        const margin = Math.max(10, length);
        this.setWindow(this.begin - margin, length + 2 * margin);
    }

    toPercent(position) {
        return `${(position - this.windowStart) / this.windowLength * 100}%`;
    }

    drawEditor() {
        const { $, begin, end, duration, windowStart, windowLength } = this;
        for (const [selector, value, min, max] of [['.begin', begin, 0, end], ['.end', end, begin, duration]]) {
            const handle = $(`.clipHandle${selector}`);
            handle.style.left = this.toPercent(value);
            handle.setAttribute('aria-valuemin', min);
            handle.setAttribute('aria-valuemax', max);
            handle.setAttribute('aria-valuenow', value);
            handle.setAttribute('aria-valuetext', formatTime(value, 1));
        }
        Object.assign($('.clipRange').style, { left: this.toPercent(begin), width: `${(end - begin) / windowLength * 100}%` });
        Object.assign($('.clipMark').style, { left: `${begin / duration * 100}%`, width: `${(end - begin) / duration * 100}%` });
        Object.assign($('.clipWindow').style, { left: `${windowStart / duration * 100}%`, width: `${windowLength / duration * 100}%` });
        $('.beginTime').textContent = formatTime(begin, 1);
        $('.endTime').textContent = formatTime(end, 1);

        // About one label per 90 pixels, at round times.
        const wanted = windowLength / Math.max(2, $('.clipZoomTrack').clientWidth / 90);
        const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].find(s => s >= wanted) || 7200;
        const ticks = [];
        for (let t = Math.ceil(Math.max(0, windowStart) / step) * step; t <= Math.min(duration, windowStart + windowLength); t += step) {
            const tick = document.createElement('div');
            tick.className = 'clipTick';
            tick.style.left = this.toPercent(t);
            tick.textContent = formatTime(t, step < 1 ? 1 : 0);
            ticks.push(tick);
        }
        $('.clipTicks').replaceChildren(...ticks);
    }

    setUpDragging() {
        const { $ } = this;
        /** Calls onMove with the horizontal position (0 to 1, outside of the track also less or more). */
        const draggable = (el, track, onMove, onStart) => {
            el.addEventListener('pointerdown', e => {
                if (e.button) return;
                e.preventDefault();
                e.stopPropagation();
                el.focus?.({ preventScroll: true });
                el.setPointerCapture(e.pointerId);
                const rect = track.getBoundingClientRect();
                const fraction = event => (event.clientX - rect.left) / rect.width;
                this.drag = { fraction: fraction(e) };
                onStart?.(this.drag);
                onMove(this.drag);
                // Runs all the time and not only on movements: the timeline scrolls while the pointer is held at its edge.
                const timer = setInterval(() => onMove(this.drag), 40);
                const move = event => {
                    this.drag.fraction = fraction(event);
                };
                const stop = event => {
                    clearInterval(timer);
                    if (event.type === 'pointerup') {
                        this.drag.fraction = fraction(event);
                        this.drag.last = true;
                        onMove(this.drag);
                    }
                    el.removeEventListener('pointermove', move);
                    el.removeEventListener('pointerup', stop);
                    el.removeEventListener('pointercancel', stop);
                    this.drag = null;
                };
                el.addEventListener('pointermove', move);
                el.addEventListener('pointerup', stop);
                el.addEventListener('pointercancel', stop);
            });
        };

        const zoomTrack = $('.clipZoomTrack');
        const scrollAtEdge = drag => {
            const over = drag.fraction < 0.02 ? drag.fraction - 0.02 : drag.fraction > 0.98 ? drag.fraction - 0.98 : 0;
            if (over && !drag.last) this.setWindow(this.windowStart + clamp(over, -0.1, 0.1) * this.windowLength * 0.25, this.windowLength);
            return this.windowStart + clamp(drag.fraction, 0, 1) * this.windowLength;
        };
        // The marker keeps its distance to the pointer, so it doesn't jump when it is touched.
        const markerDrag = (selector, get, set) => draggable($(selector), zoomTrack, drag => {
            const value = scrollAtEdge(drag) + drag.offset;
            if (Math.abs(value - get()) > 0.001) set(value);
        }, drag => {
            drag.offset = get() - (this.windowStart + drag.fraction * this.windowLength);
        });
        markerDrag('.clipHandle.begin', () => this.begin, value => this.setBegin(value, true));
        markerDrag('.clipHandle.end', () => this.end, value => this.setEnd(value, true));

        const seekOnce = (drag, position) => {
            if (position !== drag.position) this.seek(position);
            drag.position = position;
        };
        draggable(zoomTrack, zoomTrack, drag => seekOnce(drag, scrollAtEdge(drag)));
        draggable($('.clipTrack'), $('.clipTrack'), drag => seekOnce(drag, this.begin + clamp(drag.fraction, 0, 1) * (this.end - this.begin)));
        draggable($('.clipOverview'), $('.clipOverview'), drag => this.setWindow(drag.fraction * this.duration - this.windowLength / 2, this.windowLength));

        zoomTrack.addEventListener('wheel', e => {
            e.preventDefault();
            const rect = zoomTrack.getBoundingClientRect();
            this.zoom(e.deltaY > 0 ? 1.25 : 0.8, this.windowStart + (e.clientX - rect.left) / rect.width * this.windowLength);
        }, { passive: false });
    }
}
