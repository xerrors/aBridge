/*!
 * The MIT License (MIT)
 *
 * Copyright (c) 2023 Paul Miller (https://paulmillr.com)
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the “Software”), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
import decodeQR from "qr/decode.js";

// Keep frames on the device. Stop also covers cancellation while the permission prompt is open.
export function scanDeviceKey(
  video: HTMLVideoElement,
  accept: (key: string) => void,
  fail: (message: string) => void,
): () => void {
  let stopped = false;
  let stream: MediaStream | undefined;
  let timer: number | undefined;
  function stop() {
    stopped = true;
    window.clearTimeout(timer);
    stream?.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
  }

  function cameraUnavailable() {
    if (stopped) return;
    stop();
    fail("无法使用相机。请检查相机权限，或手动填写 Device Key");
  }

  async function start() {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } } });
    if (stopped) return stop();
    stream.getVideoTracks()[0]?.addEventListener("ended", cameraUnavailable, { once: true });
    video.srcObject = stream;
    await video.play();
    if (stopped) return;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error();
    const readFrame = () => {
      if (stopped) return;
      if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
        const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
        const width = Math.max(1, Math.round(video.videoWidth * scale));
        const height = Math.max(1, Math.round(video.videoHeight * scale));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = context.getImageData(0, 0, canvas.width, canvas.height);
        let value: string | undefined;
        try {
          value = decodeQR(frame);
        } catch {
          // Frames between detections normally contain no decodable symbol.
        }
        if (value !== undefined) {
          stop();
          if (/^abr_device_[A-Za-z0-9_-]{43}$/.test(value)) accept(value);
          else fail("请扫描管理台生成的 Android 设备凭证二维码");
          return;
        }
      }
      timer = window.setTimeout(readFrame, 180);
    };
    readFrame();
  }
  void start().catch(cameraUnavailable);
  return stop;
}
