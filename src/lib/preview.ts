/** Each loaded source owns one queue. A superseded decode cannot publish a frame. */
export function previewQueue<T>(
  decode: (seconds: number, signal: AbortSignal) => Promise<T>,
  render: (seconds: number, status: 'loading' | 'unavailable' | 'ready', frame?: T) => void,
  budget = 5000,
) {
  let active: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let target: number | undefined;

  function cancel() {
    clearTimeout(timer);
    active?.abort();
    active = undefined;
    target = undefined;
  }

  function request(seconds: number, blocked = false) {
    if (target === seconds && !blocked) return;
    cancel();
    if (blocked || failures >= 2) {
      render(seconds, 'unavailable');
      return;
    }
    target = seconds;
    render(seconds, 'loading');
    timer = setTimeout(() => {
      const controller = new AbortController();
      active = controller;
      const fail = () => {
        if (active !== controller) return;
        active = undefined;
        controller.abort();
        failures++;
        render(seconds, 'unavailable');
      };
      timer = setTimeout(fail, budget);
      decode(seconds, controller.signal).then((frame) => {
        if (active !== controller) return;
        clearTimeout(timer);
        active = undefined;
        failures = 0;
        render(seconds, 'ready', frame);
      }, fail);
    }, 180);
  }
  return { request, cancel };
}

export function isDirectMedia(url: string) {
  return /\.(mp4|m4v|webm|mov)(?:$|[?#])/i.test(url.split(/[?#]/)[0]) || url.startsWith('blob:');
}

/** A CMS list index alone cannot prove a consecutive pair. */
export function consecutiveEpisodes(a: string, b: string, labels?: [string, string]) {
  if (labels) {
    const [from, to] = labels.map(text => text.match(/^(?:第(\d+)集|S(\d+)E(\d+))$/i));
    return !!from && !!to && from[2] === to[2] && Number(to[1] || to[3]) === Number(from[1] || from[3]) + 1;
  }
  const parse = (url: string) =>
    url.split(/[?#]/)[0].match(/^(.*?\bS\d+E)(\d+)(\.(?:m3u8|mp4))$/i);
  const from = parse(a);
  const to = parse(b);
  return !!from && !!to && from[1] === to[1] && from[3] === to[3] &&
    Number(to[2]) === Number(from[2]) + 1;
}
