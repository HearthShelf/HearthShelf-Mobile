export function decemberKey(userId: string | undefined, year: number, now = new Date()) {
  return userId && now.getMonth() === 11 && now.getFullYear() === year
    ? 'hearthshelf:review:opened:' + encodeURIComponent(userId) + ':' + year
    : null
}
