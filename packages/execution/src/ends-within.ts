/** Whether `done` settles within `ms`. It never rejects and leaves no timer behind. */
export async function endsWithin(done: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms));
  });
  const settled = () => true;
  try {
    return await Promise.race([done.then(settled, settled), late]);
  } finally {
    clearTimeout(timer);
  }
}
