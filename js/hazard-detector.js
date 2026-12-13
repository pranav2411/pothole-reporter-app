/**
 * GeoPothole AI — Free In-Browser 2-Class YOLOv8n ONNX Detector
 * Detects:
 *   0: pothole
 *   1: bulk_garbage
 *
 * Uses onnxruntime-web (loaded via CDN in index.html) so inference costs $0
 * and runs in real time on phone/laptop GPU/CPU.
 */
(function (global) {
    const MODEL_URL = '/models/road-hazard.onnx';
    const INPUT_SIZE = 640;
    const CLASSES = ['pothole', 'bulk_garbage'];
    const CONF_THRESHOLD = 0.45;
    const IOU_THRESHOLD = 0.45;

    let session = null;
    let loadAttempted = false;
    let modelStatus = 'idle'; // 'idle' | 'loading' | 'ready' | 'missing' | 'error'
    let offscreenCanvas = null;
    let offscreenCtx = null;

    function ensureOffscreenCanvas() {
        if (!offscreenCanvas) {
            offscreenCanvas = document.createElement('canvas');
            offscreenCanvas.width = INPUT_SIZE;
            offscreenCanvas.height = INPUT_SIZE;
            offscreenCtx = offscreenCanvas.getContext('2d', { willReadFrequently: true });
        }
        return { canvas: offscreenCanvas, ctx: offscreenCtx };
    }

    async function initHazardModel() {
        if (session) return true;
        if (loadAttempted && modelStatus === 'missing') return false;
        if (typeof global.ort === 'undefined') {
            modelStatus = 'error';
            return false;
        }

        loadAttempted = true;
        modelStatus = 'loading';

        try {
            const headRes = await fetch(MODEL_URL, { method: 'HEAD' });
            if (!headRes.ok) {
                modelStatus = 'missing';
                console.warn('[HazardDetector] Custom model not found at', MODEL_URL, '- train via ml/train_road_hazard.py');
                return false;
            }

            session = await global.ort.InferenceSession.create(MODEL_URL, {
                executionProviders: ['wasm']
            });
            modelStatus = 'ready';
            console.log('[HazardDetector] Custom 2-class ONNX model loaded.');
            return true;
        } catch (err) {
            modelStatus = 'error';
            console.warn('[HazardDetector] Failed to load ONNX model:', err.message);
            return false;
        }
    }

    function getModelStatus() {
        return modelStatus;
    }

    function preprocess(sourceEl) {
        const { ctx } = ensureOffscreenCanvas();
        ctx.drawImage(sourceEl, 0, 0, INPUT_SIZE, INPUT_SIZE);
        const imgData = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;

        const floatData = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);
        const channelSize = INPUT_SIZE * INPUT_SIZE;

        for (let i = 0; i < channelSize; i++) {
            const offset = i * 4;
            floatData[i] = imgData[offset] / 255.0;
            floatData[channelSize + i] = imgData[offset + 1] / 255.0;
            floatData[2 * channelSize + i] = imgData[offset + 2] / 255.0;
        }

        return new global.ort.Tensor('float32', floatData, [1, 3, INPUT_SIZE, INPUT_SIZE]);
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

    function decodeYoloOutput(outputTensor, targetW, targetH) {
        const data = outputTensor.data;
        const dims = outputTensor.dims; // Expect [1, 4 + nc, N] e.g. [1, 6, 8400]
        if (!dims || dims.length !== 3) return [];

        const numAttrs = dims[1];
        const numBoxes = dims[2];
        const numClasses = numAttrs - 4;
        const scaleX = targetW / INPUT_SIZE;
        const scaleY = targetH / INPUT_SIZE;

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
                const cx = data[0 * numBoxes + i] * scaleX;
                const cy = data[1 * numBoxes + i] * scaleY;
                const w = data[2 * numBoxes + i] * scaleX;
                const h = data[3 * numBoxes + i] * scaleY;

                candidates.push({
                    class: CLASSES[bestClassIdx] || 'pothole',
                    confidence: bestScore,
                    x: cx,
                    y: cy,
                    width: w,
                    height: h
                });
            }
        }

        return applyNMS(candidates);
    }

    async function detectHazards(sourceEl, targetW, targetH) {
        const ready = await initHazardModel();
        if (!ready || !session) {
            return { modelReady: false, detections: [] };
        }

        try {
            const inputTensor = preprocess(sourceEl);
            const inputName = session.inputNames[0];
            const outputs = await session.run({ [inputName]: inputTensor });
            const outputName = session.outputNames[0];
            const detections = decodeYoloOutput(outputs[outputName], targetW, targetH);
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
            const isGarbage = det.class === 'bulk_garbage';
            const color = isGarbage ? '#F59E0B' : '#EF4444';
            const labelText = `${isGarbage ? 'BULK GARBAGE' : 'POTHOLE'} ${(det.confidence * 100).toFixed(0)}%`;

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

    global.HazardDetector = {
        initHazardModel,
        getModelStatus,
        detectHazards,
        drawDetectionsOverlay
    };
})(window);
