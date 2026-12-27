import { failureOf, type DesktopAnswer } from "../../../packages/contracts/src/index.ts";

/** Does `work` for the window. Its failure is a part of the answer and never an error. */
export async function answerOf<T>(work: () => Promise<T>): Promise<DesktopAnswer<T>> {
  try {
    return { ok: true, result: await work() };
  } catch (error) {
    return { ok: false, failure: failureOf(error) };
  }
}
