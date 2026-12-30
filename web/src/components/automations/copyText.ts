import { copyTextSafely } from "../../api";
import type { NotifyFn } from "../ToastStack";

export async function copyText(text: string, onNotify: NotifyFn, done: string): Promise<void> {
  if (await copyTextSafely(text)) onNotify("success", done);
  else onNotify("error", "Copying failed. Select the text and copy it yourself.");
}
