import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createWorker } from 'tesseract.js';
import Fuse from 'fuse.js';
import { normalizeMtgData } from '../../services/api';

const API = 'https://api.scryfall.com';
const getJson = async (path) => {
    const r = await fetch(API + path);
    if (!r.ok) throw new Error('Scryfall ' + r.status);
    return r.json();
};

// Largest card-shaped box (63x88) in the middle of the picture. The on-screen guide uses the same box.
const cardBox = (W, H) => {
    let h = H * 0.9, w = (h * 63) / 88;
    if (w > W * 0.9) { w = W * 0.9; h = (w * 88) / 63; }
    return [(W - w) / 2, (H - h) / 2, w, h];
};
const grab = (src, W, H, outW) => {
    const [x, y, w, h] = cardBox(W, H);
    const c = document.createElement('canvas');
    c.width = outW || w;
    c.height = (c.width * 88) / 63;
    c.getContext('2d').drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
    return c;
};

// Cut out one strip of the card, enlarge it, and make dark text on a light background.
const strip = (card, [x, y, w, h], hard) => {
    const c = document.createElement('canvas');
    c.width = 1400;
    c.height = (card.height * h * 1400) / (card.width * w);
    const g = c.getContext('2d');
    g.drawImage(card, card.width * x, card.height * y, card.width * w, card.height * h, 0, 0, c.width, c.height);
    const img = g.getImageData(0, 0, c.width, c.height), d = img.data, lum = [];
    let lo = 255, hi = 0, sum = 0;
    for (let i = 0; i < d.length; i += 4) {
        const l = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
        lum.push(l); sum += l; lo = Math.min(lo, l); hi = Math.max(hi, l);
    }
    const dark = sum / lum.length < 110;
    lum.forEach((l, j) => {
        let v = ((l - lo) * 255) / (hi - lo || 1);
        if (dark) v = 255 - v;
        if (hard) v = v > 135 ? 255 : 0;
        d[j * 4] = d[j * 4 + 1] = d[j * 4 + 2] = v;
    });
    g.putImageData(img, 0, 0);
    return c;
};

const CardScanner = ({ onCardScanned, showMessage }) => {
    const [status, setStatus] = useState('Starting camera…');
    const [matches, setMatches] = useState([]);
    const [read, setRead] = useState('');
    const [auto, setAuto] = useState(true);
    const [guide, setGuide] = useState(null);
    const [cameras, setCameras] = useState([]);
    const videoRef = useRef(null), streamRef = useRef(null), workerRef = useRef(null), fuseRef = useRef(null);
    const busy = useRef(false), request = useRef(0);
    const [cameraId, setCameraId] = useState('');
    const [info, setInfo] = useState('');
    const motion = useRef({ prev: null, last: null, still: 0 });

    // `basic` asks for any picture at all, for cameras that dislike the preferred settings
    const startCamera = useCallback(async (deviceId, basic = false) => {
        const id = ++request.current;
        streamRef.current?.getTracks().forEach(t => t.stop());
        setStatus('Starting camera…');
        try {
            const video = basic ? {} : { width: { ideal: 1920 }, height: { ideal: 1080 }, ...(!deviceId && { facingMode: { ideal: 'environment' } }) };
            if (deviceId) video.deviceId = { exact: deviceId };
            const stream = await navigator.mediaDevices.getUserMedia({ video: Object.keys(video).length ? video : true });
            // A newer request (or closing the scanner) makes this one stale
            if (id !== request.current) { stream.getTracks().forEach(t => t.stop()); return; }
            streamRef.current = stream;
            const el = videoRef.current;
            el.muted = true;
            el.srcObject = stream;
            const track = stream.getVideoTracks()[0];
            const devices = await navigator.mediaDevices.enumerateDevices();
            setCameras(devices.filter(d => d.kind === 'videoinput'));
            setCameraId(track.getSettings().deviceId || '');
            await el.play();
            setStatus('Fill the frame with one card. Avoid glare.');
            setTimeout(() => {
                if (id !== request.current) return;
                let problem = '';
                if (!el.videoWidth || track.muted) problem = 'The camera is on but sending no picture.';
                else {
                    const g = grab(el, el.videoWidth, el.videoHeight, 32).getContext('2d').getImageData(0, 0, 32, 44).data;
                    if (!g.some((v, i) => i % 4 !== 3 && v > 24)) problem = 'The camera is sending a black picture.';
                }
                setInfo(`${track.label || 'Camera'}, ${el.videoWidth} × ${el.videoHeight}`);
                if (problem) setStatus(`${problem} Check the lens cover, close other apps using the camera, or pick another camera.`);
            }, 2500);
        } catch (e) {
            console.error(e);
            if (id === request.current) setStatus(`Camera did not start (${e.name}). Tap Restart camera or use a photo.`);
        }
    }, []);

    useEffect(() => {
        startCamera();
        getJson('/catalog/card-names')
            .then(d => { fuseRef.current = new Fuse(d.data, { threshold: 0.35, ignoreLocation: true, includeScore: true }); })
            .catch(() => {});
        return () => {
            request.current += 1;
            streamRef.current?.getTracks().forEach(t => t.stop());
            workerRef.current?.then(w => w.terminate());
            workerRef.current = null;
        };
    }, [startCamera]);

    const ocr = async (image, mode) => {
        workerRef.current = workerRef.current || createWorker('eng');
        const worker = await workerRef.current;
        await worker.setParameters({ tessedit_pageseg_mode: mode });
        return (await worker.recognize(image)).data.text.trim();
    };

    const identify = async (card) => {
        if (busy.current) return;
        busy.current = true;
        setMatches([]);
        setStatus('Reading…');
        try {
            // Set code and collector number, bottom left
            const foot = await ocr(strip(card, [0.03, 0.915, 0.5, 0.075]), '6');
            const set = foot.match(/\b([A-Z0-9]{3,4})\b\W{0,4}(?:EN|ES|FR|DE|IT|PT|JA)\b/)?.[1];
            const num = foot.match(/\b0*([1-9]\d{0,3})\b/)?.[1];
            let found = null, title = '';
            for (const hard of [false, true]) {
                title = (await ocr(strip(card, [0.05, 0.035, 0.74, 0.075], hard), '7')).replace(/[^a-zA-Z0-9',\- ]/g, '').trim();
                if (title.length < 3) continue;
                found = await getJson('/cards/named?fuzzy=' + encodeURIComponent(title)).catch(() => null);
                const guess = !found && fuseRef.current?.search(title)[0];
                if (guess) found = await getJson('/cards/named?exact=' + encodeURIComponent(guess.item)).catch(() => null);
                if (found) break;
            }
            setRead(title);
            let list = [];
            if (found) {
                const all = await getJson('/cards/search?unique=prints&q=' + encodeURIComponent(`!"${found.name}" game:paper`));
                const exact = c => (c.set === set?.toLowerCase() ? 2 : 0) + (c.collector_number === num ? 1 : 0);
                list = all.data.sort((a, b) => exact(b) - exact(a));
            } else if (set && num) {
                list = [await getJson(`/cards/${set.toLowerCase()}/${num}`)];
            }
            setMatches(list.slice(0, 24));
            setStatus(list.length ? 'Tap your printing to add it.' : 'No match. Flatten the card, reduce glare and try again.');
        } catch (e) {
            console.error(e);
            setStatus('Could not look up that card. Try again.');
        }
        busy.current = false;
    };

    // Auto-scan once the picture is still, detailed, and different from the last scan
    useEffect(() => {
        if (!auto || matches.length) return;
        const timer = setInterval(() => {
            const v = videoRef.current, m = motion.current;
            if (busy.current || !v?.videoWidth) return;
            const small = grab(v, v.videoWidth, v.videoHeight, 64);
            const d = small.getContext('2d').getImageData(0, 0, 64, small.height).data;
            const g = [];
            for (let i = 0; i < d.length; i += 4) g.push(d[i + 1]);
            const diff = a => (a ? g.reduce((s, p, i) => s + Math.abs(p - a[i]), 0) / g.length : 99);
            const edge = g.reduce((s, p, i) => s + Math.abs(p - (i ? g[i - 1] : p)), 0) / g.length;
            m.still = diff(m.prev) < 7 && edge > 9 ? m.still + 1 : 0;
            m.prev = g;
            if (m.still >= 3 && diff(m.last) > 18) {
                m.last = g;
                m.still = 0;
                identify(grab(v, v.videoWidth, v.videoHeight));
            }
        }, 300);
        return () => clearInterval(timer);
    });

    const fitGuide = () => {
        const { videoWidth: W, videoHeight: H } = videoRef.current;
        const [x, y, w, h] = cardBox(W, H);
        setGuide({ left: `${(x / W) * 100}%`, top: `${(y / H) * 100}%`, width: `${(w / W) * 100}%`, height: `${(h / H) * 100}%` });
    };
    const scanNow = () => {
        const v = videoRef.current;
        if (v?.videoWidth) identify(grab(v, v.videoWidth, v.videoHeight));
    };
    const fromPhoto = async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        try {
            const img = await createImageBitmap(file, { imageOrientation: 'from-image' });
            identify(grab(img, img.width, img.height));
        } catch {
            showMessage('Could not open that photo.', 'error');
        }
    };
    const pick = (card) => {
        const face = card.card_faces?.[0] || {};
        onCardScanned(normalizeMtgData({ ...card, image_uris: card.image_uris || face.image_uris, oracle_text: card.oracle_text || face.oracle_text }));
        setMatches([]);
        setStatus('Added. Show the next card.');
    };

    const button = 'px-4 py-2 rounded-lg bg-gray-700 text-white hover:bg-gray-600';
    return (
        <div className="space-y-3 text-white">
            <div className="relative bg-black rounded-xl overflow-hidden">
                <video ref={videoRef} onResize={fitGuide} onLoadedMetadata={fitGuide} className="block w-full" autoPlay playsInline muted />
                {guide && <div style={guide} className="absolute border-4 border-yellow-300 rounded-xl pointer-events-none" />}
            </div>
            <p role="status">{status}</p>
            {info && <p className="text-sm text-gray-300">Camera: {info}</p>}
            {read && <p className="text-sm text-gray-300">Title read as: {read}</p>}
            <div className="flex flex-wrap gap-2 items-center">
                <button type="button" onClick={scanNow} className={button}>Scan card</button>
                <label className="flex gap-1"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} /> Auto-scan</label>
                <label className={button}>Use a photo<input type="file" accept="image/*" capture="environment" onChange={fromPhoto} className="hidden" /></label>
                <button type="button" onClick={() => startCamera(cameraId, true)} className={button}>Restart camera</button>
                {cameras.length > 1 && (
                    <select aria-label="Camera" value={cameraId} onChange={e => startCamera(e.target.value)} className={button}>
                        {cameras.map((c, i) => <option key={c.deviceId} value={c.deviceId}>{c.label || `Camera ${i + 1}`}</option>)}
                    </select>
                )}
            </div>
            <div className="grid grid-cols-3 gap-2">
                {matches.map(c => (
                    <button type="button" key={c.id} onClick={() => pick(c)} className="text-xs">
                        <img src={(c.image_uris || c.card_faces?.[0]?.image_uris)?.small} alt={c.name} className="rounded-md w-full" />
                        {c.set.toUpperCase()} {c.collector_number}
                    </button>
                ))}
            </div>
        </div>
    );
};

export default CardScanner;
