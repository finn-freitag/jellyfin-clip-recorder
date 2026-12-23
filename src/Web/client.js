/* Clip Recorder, loaded with every page of the Jellyfin web client:
   - adds the record button and keyboard shortcut to the video player
   - opens the page of the "Clips" library (clips.js) */
(function () {
    'use strict';

    const TICKS_PER_SECOND = 10000000;
    const VIEW_ID = 'c11b5c11b5c14b5c91b5c11b5c11b5c1'; // see ClipsViewFilter.cs
    const ROUTE = '#/clips';
    const WEB_FILES = new URL('.', document.currentScript.src).href;
    const VERSION = new URL(document.currentScript.src).search;

    // Tells the server that this client can open the Clips library, see ClipsViewFilter.cs.
    document.cookie = `clipRecorder=1; path=${new URL('../..', WEB_FILES).pathname}; SameSite=Lax`;

    const CSS = `
        .clipRecorderActive .material-icons { color: #e53935; }
        .clipRecorderBadge {
            position: fixed; top: 1.2em; left: 50%; transform: translateX(-50%); z-index: 1100;
            padding: .3em .8em; border-radius: 1em; pointer-events: none;
            background: rgba(0, 0, 0, .65); color: #fff; font-variant-numeric: tabular-nums;
        }
        .clipRecorderBadge::before { content: '●'; color: #e53935; margin-right: .4em; }
        #fallbackPage.clipsPage > :not(.clipsRoot) { display: none; }`;

    class ClipRecorder {
        constructor(deps) {
            this.name = 'Clip Recorder';
            this.type = 'clipRecorder';
            this.id = 'clipRecorder';

            this.deps = deps;
            this.playbackManager = deps.playbackManager;
            this.toast = deps.toast;
            this.connections = deps.ServerConnections;
            this.status = null;
            this.button = null;
            this.recording = null;

            const style = document.createElement('style');
            style.textContent = CSS;
            document.head.appendChild(style);

            this.addClipsPage();

            document.addEventListener('viewshow', e => {
                if (e.target.id === 'videoOsdPage') this.onPlayerShown(e.target);
            });
            document.addEventListener('viewbeforehide', e => {
                if (e.target.id === 'videoOsdPage') this.removeButton();
            });
            document.addEventListener('keydown', e => this.onKeyDown(e));

            // Playback ended or the next episode starts: save what has been recorded so far.
            deps.events.on(this.playbackManager, 'playbackstop', () => {
                if (this.recording) this.stop(this.recording.lastTicks);
            });
            // The type of the item (movie, live TV) is only known once playback has started.
            deps.events.on(this.playbackManager, 'playbackstart', () => this.updateButton());
        }

        /** The web client has no way to add pages. But every address it doesn't know ends up on its
            "page not found" page, including the menu around it, so that page is filled with our content. */
        addClipsPage() {
            const { appRouter } = this.deps;
            const getRouteUrl = appRouter.getRouteUrl;
            appRouter.getRouteUrl = function (item, options) {
                return item?.Id === VIEW_ID ? ROUTE : getRouteUrl.call(this, item, options);
            };

            document.addEventListener('viewbeforeshow', e => {
                if (e.target.id !== 'fallbackPage' || location.hash.split('?')[0] !== ROUTE) return;
                const page = e.target;
                page.classList.add('clipsPage');
                page.dataset.title = 'Clips';
                import(`${WEB_FILES}clips.js${VERSION}`)
                    .then(clips => clips.show(page, { ...this.deps, webFiles: WEB_FILES, version: VERSION, route: ROUTE }))
                    .catch(err => {
                        console.error('[ClipRecorder] could not open the clips page', err);
                        this.toast('The clips could not be loaded');
                    });
            });
        }

        async onPlayerShown(view) {
            this.removeButton();
            this.view = view;
            try {
                const api = this.connections.currentApiClient();
                const status = await api.getJSON(api.getUrl('ClipRecorder/Status'));
                if (this.view !== view || !status.CanRecord) return;
                this.status = status;
            } catch (err) {
                console.error('[ClipRecorder] could not load the settings', err);
                return;
            }

            const settings = view.querySelector('.osdControls .btnVideoOsdSettings');
            if (!settings) {
                console.error('[ClipRecorder] player controls not found');
                return;
            }
            settings.insertAdjacentHTML('beforebegin', `
                <button is="paper-icon-button-light" type="button" class="btnClipRecorder autoSize paper-icon-button-light">
                    <span class="xlargePaperIconButton material-icons" aria-hidden="true"></span>
                </button>`);
            this.button = settings.previousElementSibling;
            this.button.addEventListener('click', () => this.toggle());
            this.updateButton();
        }

        removeButton() {
            this.button?.remove();
            this.button = null;
            this.view = null;
        }

        updateButton() {
            if (!this.button) return;
            const active = !!this.recording;
            const label = `${active ? 'Stop recording clip' : 'Record clip'} (${this.status.ShortcutKey.toUpperCase()})`;
            const icon = this.button.querySelector('.material-icons');
            icon.classList.toggle('fiber_manual_record', !active);
            icon.classList.toggle('stop', active);
            this.button.classList.toggle('clipRecorderActive', active);
            this.button.classList.toggle('hide', !active && this.currentItem()?.Type === 'TvChannel');
            this.button.title = label;
            this.button.setAttribute('aria-label', label);
        }

        onKeyDown(e) {
            if (!this.button || this.button.classList.contains('hide')) return;
            if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
            if (e.key.toLowerCase() !== this.status.ShortcutKey.toLowerCase()) return;
            if (e.target.closest?.('input:not([type=range]), textarea, select, [contenteditable]')) return;
            e.preventDefault();
            this.toggle();
        }

        currentItem() {
            const player = this.playbackManager.getCurrentPlayer();
            return player && this.playbackManager.currentItem(player);
        }

        /** Position in the movie. The player itself only refreshes its time about four times per second,
            so this takes the time of the video element and adds the offset of a transcoded stream. */
        getTicks() {
            const player = this.playbackManager.getCurrentPlayer();
            if (!player) return null;
            const ticks = this.playbackManager.getCurrentTicks(player);
            const video = document.querySelector('.videoPlayerContainer video');
            if (!video) return ticks;
            const offset = ticks - Math.floor(player.currentTime() * 10000);
            return Math.max(0, Math.round(video.currentTime * TICKS_PER_SECOND + offset));
        }

        toggle() {
            if (this.recording) {
                this.stop(this.getTicks() ?? this.recording.lastTicks);
            } else {
                this.start();
            }
        }

        start() {
            const player = this.playbackManager.getCurrentPlayer();
            const item = this.currentItem();
            const startTicks = this.getTicks();
            if (!item || startTicks === null) return;

            const badge = document.createElement('div');
            badge.className = 'clipRecorderBadge';
            document.body.appendChild(badge);

            this.recording = {
                item,
                mediaSourceId: this.playbackManager.currentMediaSource(player)?.Id,
                audioStreamIndex: this.playbackManager.getAudioStreamIndex(player),
                startTicks,
                lastTicks: startTicks,
                badge,
                timer: setInterval(() => this.onTick(), 200)
            };
            this.onTick();
            this.updateButton();
        }

        onTick() {
            const rec = this.recording;
            // While the stream is being switched the video element has no valid position.
            const video = document.querySelector('.videoPlayerContainer video');
            if (video && video.readyState > 0) rec.lastTicks = this.getTicks() ?? rec.lastTicks;

            const seconds = Math.floor(Math.abs(rec.lastTicks - rec.startTicks) / TICKS_PER_SECOND);
            rec.badge.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
            const max = this.status.MaxClipMinutes * 60;
            if (seconds >= max) this.stop(rec.startTicks + Math.sign(rec.lastTicks - rec.startTicks) * max * TICKS_PER_SECOND);
        }

        async stop(ticks) {
            const rec = this.recording;
            this.recording = null;
            clearInterval(rec.timer);
            rec.badge.remove();
            this.updateButton();

            const api = this.connections.getApiClient(rec.item.ServerId);
            try {
                await api.ajax({
                    type: 'POST',
                    url: api.getUrl('ClipRecorder/Clips'),
                    contentType: 'application/json',
                    dataType: 'json',
                    data: JSON.stringify({
                        ItemId: rec.item.Id,
                        MediaSourceId: rec.mediaSourceId,
                        AudioStreamIndex: rec.audioStreamIndex,
                        // Rewound while recording? Then the clip is the part between both positions.
                        StartTicks: Math.min(rec.startTicks, ticks),
                        EndTicks: Math.max(rec.startTicks, ticks),
                        UtcOffsetMinutes: -new Date().getTimezoneOffset()
                    })
                });
                this.toast('Clip saved');
            } catch (err) {
                console.error('[ClipRecorder] could not save the clip', err);
                const problem = await err?.json?.().catch(() => null);
                this.toast(problem?.detail || 'Clip could not be saved');
            }
        }
    }

    window.ClipRecorderPlugin = async () => ClipRecorder;
})();
