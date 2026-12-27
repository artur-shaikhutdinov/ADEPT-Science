/** A TeX run ended because the user cancelled it. */
export class TexCancelled extends Error {}

const RETRY_MS = 200;

/**
 * Starts `work`, which has TeX make a PDF, and gives a way to cancel it. A project has one TeX run at a time, and
 * `tex.cancel` ends it, whoever started it: so the window offers this only for the run that it started itself.
 * After a cancel, `result` fails with `TexCancelled`, and the host has saved nothing.
 */
export function startTexRun<T>(cancelRun: () => Promise<{ cancelled: boolean }>, work: () => Promise<T>) {
  let ended = false;
  let asked: Promise<boolean> | undefined;
  const ask = async () => {
    // An export asks for a folder first, so its run may begin only after the click.
    while (!ended) {
      if ((await cancelRun()).cancelled) return true;
      await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    }
    return false;
  };
  const result = work()
    .finally(() => (ended = true))
    // The run can fail before the answer to the cancel is here. `cancel` below says if that request failed.
    .catch(async (error: unknown) => {
      throw (await asked?.catch(() => false)) ? new TexCancelled() : error;
    });
  const cancel = async () => {
    asked ??= ask();
    try {
      await asked;
    } catch (error) {
      // The request itself failed: the next click asks again.
      asked = undefined;
      throw error;
    }
  };
  return { result, cancel };
}
