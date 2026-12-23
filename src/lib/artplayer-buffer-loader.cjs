// Artplayer 5.4.0 reads a fresh TimeRanges at each access. A seek or
// source change can alter its length between selecting and indexing it.
module.exports = function patchLoadedTime(source) {
  const getter = 'return $video.buffered.length ? $video.buffered.end($video.buffered.length - 1) : 0;';
  if (source.split(getter).length !== 2) {
    throw new Error('Review the Artplayer loadedTime workaround against the installed version');
  }
  return source.replace(getter, 'const ranges = $video.buffered; return ranges.length ? ranges.end(ranges.length - 1) : 0;');
};
