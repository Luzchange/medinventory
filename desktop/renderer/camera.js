// Reads barcodes from a laptop or tablet camera. Works offline, and pictures never leave this file.
(() => {
  'use strict';

  const MEDICATION = ['EANUPC', 'Code128', 'Code39', 'Code93', 'DataBar', 'ITF', 'Codabar', 'DataMatrix', 'QRCode', 'Aztec'];
  const HINT = 'Hold the barcode flat inside the blue frame, about 6 to 10 inches away. If it looks blurry, move it back.';
  // The small bars on an ID need about twice the detail of a medication barcode
  const LOW_DETAIL = 'This camera shows little detail, so it may not read an ID barcode. Use a card reader for a CAC, use the phone, or type the name.';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let ready = null;
  function loadReader() {
    ready ||= window.medInventory.app.barcodeReader().then((wasm) =>
      window.ZXingWASM.prepareZXingModule({ overrides: { wasmBinary: new Uint8Array(wasm).buffer }, fireImmediately: true }));
    ready.catch(() => { ready = null; });
    return ready;
  }

  function explain(err) {
    if (err.name === 'NotAllowedError') return 'Windows is blocking the camera. Turn on Settings → Privacy & security → Camera → Let desktop apps access your camera.';
    if (err.name === 'NotReadableError' || err.name === 'AbortError') return 'The camera did not start. Close other apps that use it, such as Teams or Zoom, then try again.';
    if (err.name === 'NotFoundError') return 'No camera was found.';
    return `The camera did not start: ${err.message || err}`;
  }

  const listCameras = async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId);

  // The face sign-in (infrared) camera cannot read barcodes. On tablets the rear camera is the useful one.
  function pickCamera(cameras) {
    const usable = cameras.filter((d) => !/\bIR\b|infrared/i.test(d.label));
    return (usable.find((d) => /back|rear|environment/i.test(d.label)) || usable[0] || cameras[0])?.deviceId;
  }

  // Webcams default to 640x480, which is too coarse for the thin bars
  const open = (deviceId) => navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { width: { ideal: 1920 }, height: { ideal: 1080 }, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
  });

  /** The number as the phone sends it: a UPC-A read as EAN-13 gains a leading zero. */
  const textOf = (r) => (/^(EAN13|UPCA|EANUPC)$/.test(r.format) && /^0\d{12}$/.test(r.text) ? r.text.slice(1) : r.text);

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  function grab(video, crop, width, enlarge = 1) {
    const sw = video.videoWidth * crop;
    const sh = video.videoHeight * crop;
    const w = Math.min(width, Math.round(sw * enlarge));
    const h = Math.round((w * sh) / sw);
    canvas.width = w;
    canvas.height = h;
    const draw = (filter) => {
      ctx.filter = filter;
      ctx.drawImage(video, (video.videoWidth - sw) / 2, (video.videoHeight - sh) / 2, sw, sh, 0, 0, w, h);
      return ctx.getImageData(0, 0, w, h);
    };
    return { draw };
  }

  /** The middle of the picture with its edges sharpened: laptop cameras cannot focus up close. */
  function sharpened(video, width, radius, strength, enlarge) {
    const { draw } = grab(video, 0.67, width, enlarge);
    const image = draw('none');
    const soft = draw(`blur(${radius}px)`).data;
    const d = image.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = d[i + 1] + strength * (d[i + 1] - soft[i + 1]); // Uint8ClampedArray clamps
      d[i] = v; d[i + 1] = v; d[i + 2] = v;
    }
    return image;
  }

  // Each way reads pictures the others miss: small codes, slightly soft ones, and very blurry ones.
  const VIEWS = [
    (video) => grab(video, 1, 1280).draw('none'),
    (video) => sharpened(video, 1280, 2, 2),
    (video) => sharpened(video, 960, 3, 4),
  ];

  // ID bars can be under two pixels wide on a 720p camera; the reader finds them only once they are enlarged
  const ID_VIEWS = [
    ...VIEWS,
    (video) => sharpened(video, 1720, 4, 2, 2),
    (video) => sharpened(video, 1720, 4, 4, 2),
  ];

  function isBlack({ data }) {
    let sum = 0;
    let n = 0;
    for (let i = 1; i < data.length; i += 4 * 97) { sum += data[i]; n += 1; }
    return sum / n < 8;
  }

  /**
   * Shows the camera in `video` and calls onRead(text) until it returns true or stop() is called.
   * A code counts only when two pictures agree, so a misread bar cannot become another medication.
   */
  function start({ video, deviceId, formats = MEDICATION, onRead, onStatus }) {
    let stream = null;
    let stopped = false;
    const stop = () => {
      stopped = true;
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null;
      video.srcObject = null;
    };

    async function readLoop() {
      const views = formats.includes('PDF417') ? ID_VIEWS : VIEWS;
      const options = { formats, tryHarder: true, tryRotate: true, tryInvert: false, maxNumberOfSymbols: 1, textMode: 'Plain' };
      const began = Date.now();
      let last = '';
      let darkSince = 0;
      let status = '';
      const say = (s) => { if (s !== status) { status = s; onStatus(s); } };
      for (let turn = 0; !stopped; turn += 1) {
        if (video.readyState < 2 || !video.videoWidth) {
          if (Date.now() - began > 6000) say('The camera is on but sends no picture. Close other apps that use it, then try again.');
          await sleep(100);
          continue;
        }
        if (!status) say('Camera on. Hold the barcode inside the blue frame.');
        const view = turn % views.length;
        const image = views[view](video);
        if (view === 0) darkSince = isBlack(image) ? darkSince || Date.now() : 0;
        if (darkSince && Date.now() - darkSince > 1500) say('The camera picture is black. Open the privacy cover over the camera, or press its keyboard key.');
        else if (!darkSince && (Date.now() - began > 8000 || status.startsWith('The camera'))) say(formats.includes('PDF417') && video.videoWidth < 1600 ? LOW_DETAIL : HINT);
        const [found] = await window.ZXingWASM.readBarcodes(image, options);
        if (stopped) return;
        const text = found && found.isValid ? textOf(found) : '';
        if (text) {
          if (text === last && await onRead(text)) return;
          last = text;
        }
        await sleep(60);
      }
    }

    const started = (async () => {
      try {
        if (!navigator.mediaDevices) throw Object.assign(new Error('none'), { name: 'NotFoundError' });
        await loadReader();
        const wanted = deviceId || pickCamera(await listCameras());
        const got = await open(wanted).catch((err) => {
          if (wanted && ['OverconstrainedError', 'NotFoundError'].includes(err.name)) return open(); // that camera was unplugged
          throw err;
        });
        if (stopped) { got.getTracks().forEach((t) => t.stop()); return null; }
        stream = got;
        const track = stream.getVideoTracks()[0];
        track.addEventListener('ended', () => { if (!stopped) onStatus('The camera was disconnected. Start it again.'); });
        if ((track.getCapabilities?.().focusMode || []).includes('continuous')) {
          track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
        }
        video.srcObject = stream;
        // Not awaited: it never settles when a camera turns on but sends no picture, which readLoop explains
        video.play().catch(() => {});
        const cameras = await listCameras();
        if (stopped) return null;
        readLoop().catch((err) => { if (!stopped) onStatus(`The barcode reader stopped: ${err.message || err}`); });
        return { cameras, deviceId: track.getSettings().deviceId };
      } catch (err) {
        if (stopped) return null;
        stop();
        throw new Error(explain(err));
      }
    })();
    return { stop, started };
  }

  window.BarcodeCamera = { start };
})();
