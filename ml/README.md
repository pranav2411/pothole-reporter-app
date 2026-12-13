# Custom Free Road Hazard Model (Potholes + Bulk Garbage)

This folder contains the training pipeline to replace paid Gemini / Roboflow inference with a free, custom fine-tuned **YOLOv8n** (or **YOLO11n**) model exported to ONNX for in-browser inference (`onnxruntime-web`).

## Classes
- `0`: `pothole`
- `1`: `bulk_garbage`

## 1. Prepare Your Free Dataset
1. Download free labeled datasets in YOLO format:
   - **Potholes:** Roboflow Universe (`Pothole Detection`), RDD2022, or Kaggle Pothole datasets.
   - **Bulk Garbage:** Roboflow Universe (`Garbage Pile`, `Illegal Dumping`, `Overflowing Trash`), or TACO dataset.
2. **Optional (Recommended):** Capture 50–100 frames from your own dashcam/phone on local roads and label them for free with [CVAT](https://www.cvat.ai/) or [Label Studio](https://labelstud.io/).
3. Remap class IDs so all pothole labels use `0` and all bulk garbage labels use `1`, and place them under `ml/dataset/`:
   ```text
   ml/dataset/
     images/train/  images/val/
     labels/train/  labels/val/
   ```

## 2. Train for Free on Google Colab (T4 GPU)
```bash
pip install ultralytics onnx onnxslim onnxruntime
python ml/train_road_hazard.py --data ml/data.yaml --epochs 60 --out models/road-hazard.onnx
```

## 3. Deploy to the Web App
Copy the exported `models/road-hazard.onnx` into the project's `models/` directory (`models/road-hazard.onnx`). The frontend (`js/hazard-detector.js`) will automatically load and run it locally in the browser during Dashcam Mode and Citizen Photo Uploads.
