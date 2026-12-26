import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron';

export function validSender(event: IpcMainInvokeEvent, contents: WebContents | undefined, documentFrame: WebFrameMain | null, expected: string) {
  const frame = event.senderFrame;
  return !!contents && event.sender === contents && !!frame && frame === documentFrame && frame === contents.mainFrame &&
    frame.url.split('#')[0] === new URL(expected).href.split('#')[0];
}
