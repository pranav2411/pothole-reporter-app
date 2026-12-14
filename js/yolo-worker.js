/**
 * GeoPothole AI — Background Web Worker for YOLO11s ONNX Inference
 * Runs all heavy tensor preprocessing, inference, and NMS off the main UI thread
 * so live dashcam <video> playback and MediaRecorder stay 100% lag-free.
 */
importScripts('https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js');

// Keep WASM on 1 dedicated background thread so CPU cores stay free for MediaRecorder & smooth 60fps video
if (typeof ort !== 'undefined' && ort.env?.wasm) {
    ort.env.wasm.numThreads = 1;
}

const INPUT_SIZE = 640;
const CLASSES = ['pothole', 'bulk_garbage', 'waterlogging', 'open_manhole'];
const CONF_THRESHOLD = 0.25;
const IOU_THRESHOLD = 0.45;

let session = null;

async function initSession(modelUrl) {
    if (session) return true;
    try {
        try {
            session = await ort.InferenceSession.create(modelUrl, {
                executionProviders: ['webgpu', 'wasm']
            });
        } catch {
            session = await ort.InferenceSession.create(modelUrl, {
                executionProviders: ['wasm']
            });
        }
        return true;
    } catch (err) {
        self.postMessage({ type: 'error', error: err.message });
        return false;
    }
}

// Pure-JS bilinear ROI crop + letterbox directly from RGBA buffer (no DOM Canvas needed in Worker)
function preprocessFromRGBA(rgba, srcW, srcH, useRoadROI) {
    let roiX = 0, roiY = 0, roiW = srcW, roiH = srcH;
    if (useRoadROI && srcW > 100 && srcH > 100) {
        roiX = Math.round(srcW * 0.10);
        roiY = Math.round(srcH * 0.40);
        roiW = Math.round(srcW * 0.80);
        roiH = Math.round(srcH * 0.52);
    }

    const scale = Math.min(INPUT_SIZE / roiW, INPUT_SIZE / roiH);
    const newW = Math.round(roiW * scale);
    const newH = Math.round(roiH * scale);
    const padX = Math.floor((INPUT_SIZE - newW) / 2);
    const padY = Math.floor((INPUT_SIZE - newH) / 2);

    const channelSize = INPUT_SIZE * INPUT_SIZE;
    const floatData = new Float32Array(3 * channelSize);
    // Fill letterbox background with 114/255
    floatData.fill(114.0 / 255.0);

    for (let dy = 0; dy < newH; dy++) {
        const sy = Math.min(srcH - 1, roiY + Math.floor(dy / scale));
        const outRowOffset = (padY + dy) * INPUT_SIZE + padX;
        const inRowOffset = sy * srcW;

        for (let dx = 0; dx < newW; dx++) {
            const sx = Math.min(srcW - 1, roiX + Math.floor(dx / scale));
            const inIdx = (inRowOffset + sx) * 4;
            const outIdx = outRowOffset + dx;

            floatData[outIdx] = rgba[inIdx] / 255.0;
            floatData[channelSize + outIdx] = rgba[inIdx + 1] / 255.0;
            floatData[2 * channelSize + outIdx] = rgba[inIdx + 2] / 255.0;
        }
    }

    return {
        tensor: new ort.Tensor('float32', floatData, [1, 3, INPUT_SIZE, INPUT_SIZE]),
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
    const ax1 = a.x - a.width / 2, ay1 = a.y - a.height / 2;
    const ax2 = a.x + a.width / 2, ay2 = a.y + a.height / 2;
    const bx1 = b.x - b.width / 2, by1 = b.y - b.height / 2;
    const bx2 = b.x + b.width / 2, by2 = b.y + b.height / 2;
    const ix1 = Math.max(ax1, bx1), iy1 = Math.max(ay1, by1);
    const ix2 = Math.min(ax2, bx2), iy2 = Math.min(ay2, by2);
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
            const srcCx = prep.roiX + (data[0 * numBoxes + i] - prep.padX) / prep.scale;
            const srcCy = prep.roiY + (data[1 * numBoxes + i] - prep.padY) / prep.scale;
            const srcBoxW = data[2 * numBoxes + i] / prep.scale;
            const srcBoxH = data[3 * numBoxes + i] / prep.scale;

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

self.onmessage = async (e) => {
    const msg = e.data;
    if (msg.type === 'init') {
        const ok = await initSession(msg.modelUrl);
        self.postMessage({ type: 'ready', ok });
        return;
    }

    if (msg.type === 'infer') {
        if (!session) {
            self.postMessage({ type: 'result', id: msg.id, detections: [] });
            return;
        }
        try {
            const rgba = new Uint8ClampedArray(msg.rgbaBuffer);
            const prep = preprocessFromRGBA(rgba, msg.srcW, msg.srcH, msg.useRoadROI);
            const inputName = session.inputNames[0];
            const outputs = await session.run({ [inputName]: prep.tensor });
            const outputName = session.outputNames[0];
            const detections = decodeYoloOutput(outputs[outputName], prep, msg.targetW, msg.targetH);
            self.postMessage({ type: 'result', id: msg.id, detections });
        } catch (err) {
            self.postMessage({ type: 'result', id: msg.id, detections: [], error: err.message });
        }
    }
};
