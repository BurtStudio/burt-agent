export function reviewCountForPath(counts, path, directory = false) {
  return counts.reduce((n, item) => n + ((directory ? item.file.startsWith(path + "/") : item.file === path) ? item.count : 0), 0);
}
