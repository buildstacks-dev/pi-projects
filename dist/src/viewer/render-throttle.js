/** Runs `render` at most once per interval: at once when idle, then once more after a burst. */
export function throttle(render, intervalMs = 1000 / 15) {
    let last = 0;
    let timer;
    const run = () => { timer = undefined; last = Date.now(); render(); };
    return {
        request() {
            if (timer)
                return;
            const wait = last + intervalMs - Date.now();
            if (wait <= 0)
                run();
            else
                timer = setTimeout(run, wait);
        },
        dispose() { clearTimeout(timer); timer = undefined; },
    };
}
