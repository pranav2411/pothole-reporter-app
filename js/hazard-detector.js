/**
 * GeoPothole AI — Free In-Browser 4-Class YOLO11s ONNX Detector
 * Detects:
 *   0: pothole
 *   1: bulk_garbage
 *   2: waterlogging
 *   3: open_manhole
 * Also renders grid-based road_crack & uneven_surface detections.
 *
 * Uses Road ROI Zoom (for Dashcam Mode) + YOLOv8 letterbox preprocessing.
 */
(function (global) {
    const MODEL_URL = '/models/road-hazard.onnx';
    const INPUT_SIZE = 640;
    const CLASSES = ['pothole', 'bulk_garbage', 'waterlogging', 'open_manhole'];
    const CLASS_META = {
        pothole: { label: 'POTHOLE', color: '#EF4444' },
        bulk_garbage: { label: 'BULK GARBAGE', color: '#F59E0B' },
        waterlogging: { label: 'WATERLOGGING', color: '#0EA5E9' },
        open_manhole: { label: 'OPEN MANHOLE', color: '#A855F7' },
        road_crack: { label: 'ROAD CRACK', color: '#EAB308' },
        uneven_surface: { label: 'UNEVEN SURFACE', color: '#F97316' }
    };
    const CONF_THRESHOLD = 0.25;
    const IOU_THRESHOLD = 0.45;

    let session = null;
    let worker = null;
    let workerReady = false;
    let workerInitPromise = null;
    let reqCounter = 0;
    const pendingCallbacks = new Map();

    let loadAttempted = false;
    let modelStatus = 'idle'; // 'idle' | 'loading' | 'ready' | 'missing' | 'error'
    let offscreenCanvas = null;
    let offscreenCtx = null;
    let roiCanvas = null;
    let roiCtx = null;
    let transferCanvas = null;
    let transferCtx = null;

    function ensureOffscreenCanvas() {
        if (!offscreenCanvas) {
            offscreenCanvas = document.createElement('canvas');
            offscreenCanvas.width = INPUT_SIZE;
            offscreenCanvas.height = INPUT_SIZE;
            offscreenCtx = offscreenCanvas.getContext('2d', { willReadFrequently: true });
        }
        return { canvas: offscreenCanvas, ctx: offscreenCtx };
    }

    function ensureRoiCanvas(w, h) {
        if (!roiCanvas) {
            roiCanvas = document.createElement('canvas');
            roiCtx = roiCanvas.getContext('2d', { willReadFrequently: true });
        }
        if (roiCanvas.width !== w || roiCanvas.height !== h) {
            roiCanvas.width = w;
            roiCanvas.height = h;
        }
        return { canvas: roiCanvas, ctx: roiCtx };
    }

    async function initHazardModel() {
        if (workerReady || session) return true;
        if (workerInitPromise) return workerInitPromise;
        if (loadAttempted && modelStatus === 'missing') return false;

        loadAttempted = true;
        modelStatus = 'loading';

        workerInitPromise = (async () => {
            try {
                const headRes = await fetch(MODEL_URL, { method: 'HEAD' });
                if (!headRes.ok) {
                    modelStatus = 'missing';
                    console.warn('[HazardDetector] Custom model not found at', MODEL_URL);
                    return false;
                }

                // Prefer background Web Worker so live video & MediaRecorder never lag
                if (typeof global.Worker !== 'undefined') {
                    const ok = await new Promise((resolve) => {
                        try {
                            worker = new global.Worker('/js/yolo-worker.js?v=8');
                            worker.onmessage = (e) => {
                                const msg = e.data;
                                if (msg.type === 'ready') {
                                    workerReady = Boolean(msg.ok);
                                    modelStatus = workerReady ? 'ready' : 'error';
                                    resolve(workerReady);
                                } else if (msg.type === 'result') {
                                    const cb = pendingCallbacks.get(msg.id);
                                    if (cb) {
                                        pendingCallbacks.delete(msg.id);
                                        cb(msg.detections || []);
                                    }
                                } else if (msg.type === 'error') {
                                    console.warn('[HazardDetector Worker]', msg.error);
                                    resolve(false);
                                }
                            };
                            worker.onerror = (err) => {
                                console.warn('[HazardDetector Worker error]', err.message);
                                resolve(false);
                            };
                            worker.postMessage({ type: 'init', modelUrl: MODEL_URL });
                        } catch {
                            resolve(false);
                        }
                    });
                    if (ok) {
                        console.log('[HazardDetector] Custom 4-class ONNX model loaded in Web Worker.');
                        return true;
                    }
                    worker = null;
                }

                if (typeof global.ort === 'undefined') {
                    modelStatus = 'error';
                    return false;
                }
                try {
                    session = await global.ort.InferenceSession.create(MODEL_URL, {
                        executionProviders: ['webgpu', 'wasm']
                    });
                } catch {
                    session = await global.ort.InferenceSession.create(MODEL_URL, {
                        executionProviders: ['wasm']
                    });
                }
                modelStatus = 'ready';
                console.log('[HazardDetector] Custom 4-class ONNX model loaded on main thread.');
                return true;
            } catch (err) {
                modelStatus = 'error';
                console.warn('[HazardDetector] Failed to load ONNX model:', err.message);
                return false;
            }
        })();

        return workerInitPromise;
    }

    function getModelStatus() {
        return modelStatus;
    }

    // YOLOv8 Letterbox resize with optional Road ROI Zoom (crops out sky & dashboard)
    function preprocess(sourceEl, srcW, srcH, useRoadROI = false) {
        let inputEl = sourceEl;
        let roiX = 0, roiY = 0, roiW = srcW, roiH = srcH;

        if (useRoadROI && srcW > 100 && srcH > 100) {
            roiX = Math.round(srcW * 0.10);
            roiY = Math.round(srcH * 0.40);
            roiW = Math.round(srcW * 0.80);
            roiH = Math.round(srcH * 0.52);
            const { canvas: rCanvas, ctx: rCtx } = ensureRoiCanvas(roiW, roiH);
            rCtx.drawImage(sourceEl, roiX, roiY, roiW, roiH, 0, 0, roiW, roiH);
            inputEl = rCanvas;
        }

        const { ctx } = ensureOffscreenCanvas();
        const scale = Math.min(INPUT_SIZE / roiW, INPUT_SIZE / roiH);
        const newW = Math.round(roiW * scale);
        const newH = Math.round(roiH * scale);
        const padX = Math.floor((INPUT_SIZE - newW) / 2);
        const padY = Math.floor((INPUT_SIZE - newH) / 2);

        ctx.fillStyle = 'rgb(114, 114, 114)';
        ctx.fillRect(0, 0, INPUT_SIZE, INPUT_SIZE);
        ctx.drawImage(inputEl, padX, padY, newW, newH);

        const imgData = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
        const floatData = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);
        const channelSize = INPUT_SIZE * INPUT_SIZE;

        for (let i = 0; i < channelSize; i++) {
            const offset = i * 4;
            floatData[i] = imgData[offset] / 255.0;
            floatData[channelSize + i] = imgData[offset + 1] / 255.0;
            floatData[2 * channelSize + i] = imgData[offset + 2] / 255.0;
        }

        return {
            tensor: new global.ort.Tensor('float32', floatData, [1, 3, INPUT_SIZE, INPUT_SIZE]),
            scale,
            padX,
            padY,
            roiX,
            roiY,
            srcW,
            srcH
        };
    }

    function computeIoU(a, b) {
        const ax1 = a.x - a.width / 2;
        const ay1 = a.y - a.height / 2;
        const ax2 = a.x + a.width / 2;
        const ay2 = a.y + a.height / 2;

        const bx1 = b.x - b.width / 2;
        const by1 = b.y - b.height / 2;
        const bx2 = b.x + b.width / 2;
        const by2 = b.y + b.height / 2;

        const ix1 = Math.max(ax1, bx1);
        const iy1 = Math.max(ay1, by1);
        const ix2 = Math.min(ax2, bx2);
        const iy2 = Math.min(ay2, by2);

        const interArea = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
        const unionArea = a.width * a.height + b.width * b.height - interArea;
        return unionArea > 0 ? interArea / unionArea : 0;
    }

    function applyNMS(boxes) {
        const sorted = [...boxes].sort((a, b) => b.confidence - a.confidence);
        const kept = [];

        while (sorted.length > 0) {
            const current = sorted.shift();
            kept.push(current);
            for (let i = sorted.length - 1; i >= 0; i--) {
                if (sorted[i].class === current.class && computeIoU(current, sorted[i]) > IOU_THRESHOLD) {
                    sorted.splice(i, 1);
                }
            }
        }
        return kept;
    }

    function decodeYoloOutput(outputTensor, prep, targetW, targetH) {
        const data = outputTensor.data;
        const dims = outputTensor.dims;
        if (!dims || dims.length !== 3) return [];

        const numAttrs = dims[1];
        const numBoxes = dims[2];
        const numClasses = numAttrs - 4;
        const toTargetX = targetW / prep.srcW;
        const toTargetY = targetH / prep.srcH;

        const candidates = [];
        for (let i = 0; i < numBoxes; i++) {
            let bestClassIdx = 0;
            let bestScore = 0;

            for (let c = 0; c < numClasses; c++) {
                const score = data[(4 + c) * numBoxes + i];
                if (score > bestScore) {
                    bestScore = score;
                    bestClassIdx = c;
                }
            }

            if (bestScore >= CONF_THRESHOLD) {
                const rawCx = data[0 * numBoxes + i];
                const rawCy = data[1 * numBoxes + i];
                const rawW = data[2 * numBoxes + i];
                const rawH = data[3 * numBoxes + i];

                // Un-letterbox from ROI -> map back to full source -> scale to targetW x targetH
                const srcCx = prep.roiX + (rawCx - prep.padX) / prep.scale;
                const srcCy = prep.roiY + (rawCy - prep.padY) / prep.scale;
                const srcBoxW = rawW / prep.scale;
                const srcBoxH = rawH / prep.scale;

                const cx = Math.max(0, Math.min(targetW, srcCx * toTargetX));
                const cy = Math.max(0, Math.min(targetH, srcCy * toTargetY));
                const w = Math.min(targetW, srcBoxW * toTargetX);
                const h = Math.min(targetH, srcBoxH * toTargetY);

                if (w > 8 && h > 8) {
                    candidates.push({
                        class: CLASSES[bestClassIdx] || 'pothole',
                        confidence: bestScore,
                        x: cx,
                        y: cy,
                        width: w,
                        height: h,
                        source: 'yolo'
                    });
                }
            }
        }

        return applyNMS(candidates);
    }

    async function detectHazards(sourceEl, targetW, targetH, options = {}) {
        const ready = await initHazardModel();
        if (!ready) {
            return { modelReady: false, detections: [] };
        }

        const srcW = sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width || targetW;
        const srcH = sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height || targetH;

        // Offload inference to background Web Worker (zero-copy Transferable buffer)
        if (workerReady && worker) {
            try {
                let imgData;
                if (sourceEl instanceof HTMLCanvasElement && sourceEl.width === targetW && sourceEl.height === targetH) {
                    const sCtx = sourceEl.getContext('2d', { willReadFrequently: true });
                    imgData = sCtx.getImageData(0, 0, targetW, targetH);
                } else {
                    if (!transferCanvas) {
                        transferCanvas = document.createElement('canvas');
                        transferCtx = transferCanvas.getContext('2d', { willReadFrequently: true });
                    }
                    if (transferCanvas.width !== targetW || transferCanvas.height !== targetH) {
                        transferCanvas.width = targetW;
                        transferCanvas.height = targetH;
                    }
                    transferCtx.drawImage(sourceEl, 0, 0, targetW, targetH);
                    imgData = transferCtx.getImageData(0, 0, targetW, targetH);
                }
                const buffer = imgData.data.buffer;

                const detections = await new Promise((resolve) => {
                    const id = ++reqCounter;
                    const timer = setTimeout(() => {
                        pendingCallbacks.delete(id);
                        resolve([]);
                    }, 5000);
                    pendingCallbacks.set(id, (dets) => {
                        clearTimeout(timer);
                        resolve(dets);
                    });
                    worker.postMessage({
                        type: 'infer',
                        id,
                        rgbaBuffer: buffer,
                        srcW: targetW,
                        srcH: targetH,
                        targetW,
                        targetH,
                        useRoadROI: Boolean(options.useRoadROI)
                    }, [buffer]);
                });
                return { modelReady: true, detections };
            } catch (err) {
                console.warn('[HazardDetector] Worker inference error:', err.message);
                return { modelReady: true, detections: [] };
            }
        }

        if (!session) {
            return { modelReady: false, detections: [] };
        }

        try {
            const prep = preprocess(sourceEl, srcW, srcH, Boolean(options.useRoadROI));
            const inputName = session.inputNames[0];
            const outputs = await session.run({ [inputName]: prep.tensor });
            const outputName = session.outputNames[0];
            const detections = decodeYoloOutput(outputs[outputName], prep, targetW, targetH);
            return { modelReady: true, detections };
        } catch (err) {
            console.warn('[HazardDetector] Inference error:', err.message);
            return { modelReady: true, detections: [] };
        }
    }

    function drawDetectionsOverlay(overlayCanvas, detections, sourceW, sourceH) {
        if (!overlayCanvas) return;
        const rect = overlayCanvas.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;

        overlayCanvas.width = rect.width;
        overlayCanvas.height = rect.height;
        const ctx = overlayCanvas.getContext('2d');
        ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

        if (!detections || detections.length === 0) return;

        const scaleX = overlayCanvas.width / (sourceW || 640);
        const scaleY = overlayCanvas.height / (sourceH || 480);

        detections.forEach(det => {
            const meta = CLASS_META[det.class] || CLASS_META.pothole;
            const color = meta.color;
            const labelText = `${meta.label} ${(det.confidence * 100).toFixed(0)}%`;

            const w = det.width * scaleX;
            const h = det.height * scaleY;
            const x = det.x * scaleX - w / 2;
            const y = det.y * scaleY - h / 2;

            ctx.strokeStyle = color;
            ctx.lineWidth = 3;
            ctx.strokeRect(x, y, w, h);

            ctx.font = 'bold 12px Plus Jakarta Sans, Arial, sans-serif';
            const textW = ctx.measureText(labelText).width + 12;
            const labelY = Math.max(0, y - 22);

            ctx.fillStyle = color;
            ctx.fillRect(x, labelY, textW, 20);
            ctx.fillStyle = '#FFFFFF';
            ctx.fillText(labelText, x + 6, labelY + 14);
        });
    }

    function drawDetectionsOnCanvas(canvas, detections) {
        if (!canvas || !detections || detections.length === 0) return;
        const ctx = canvas.getContext('2d');
        detections.forEach(det => {
            const meta = CLASS_META[det.class] || CLASS_META.pothole;
            const color = meta.color;
            const labelText = `${meta.label} ${(det.confidence * 100).toFixed(0)}%`;

            const x = det.x - det.width / 2;
            const y = det.y - det.height / 2;

            ctx.strokeStyle = color;
            ctx.lineWidth = 4;
            ctx.strokeRect(x, y, det.width, det.height);

            ctx.font = 'bold 16px sans-serif';
            const textW = ctx.measureText(labelText).width + 12;
            const labelY = Math.max(0, y - 24);
            ctx.fillStyle = color;
            ctx.fillRect(Math.max(0, x), labelY, textW, 22);
            ctx.fillStyle = '#FFFFFF';
            ctx.fillText(labelText, Math.max(4, x + 6), labelY + 16);
        });
    }

    global.HazardDetector = {
        initHazardModel,
        getModelStatus,
        detectHazards,
        drawDetectionsOverlay,
        drawDetectionsOnCanvas
    };
})(window);
