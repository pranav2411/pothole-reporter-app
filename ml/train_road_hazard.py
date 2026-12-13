"""
Train a free 2-class YOLOv8n detector (0: pothole, 1: bulk_garbage) and export
it to ONNX for in-browser inference with onnxruntime-web.

Run on Google Colab (free T4 GPU) or a local GPU machine:
    pip install ultralytics onnx onnxslim onnxruntime
    python ml/train_road_hazard.py --data ml/data.yaml --epochs 60
"""

import argparse
from pathlib import Path
from ultralytics import YOLO


def parse_args():
    parser = argparse.ArgumentParser(description="Train 2-class road hazard YOLOv8n model")
    parser.add_argument("--data", type=str, default="ml/data.yaml", help="Path to YOLO data.yaml")
    parser.add_argument("--weights", type=str, default="yolov8n.pt", help="Pretrained base weights (yolov8n.pt or yolo11n.pt)")
    parser.add_argument("--epochs", type=int, default=60, help="Training epochs")
    parser.add_argument("--imgsz", type=int, default=640, help="Input image size")
    parser.add_argument("--batch", type=int, default=16, help="Batch size")
    parser.add_argument("--out", type=str, default="models/road-hazard.onnx", help="Output ONNX path")
    return parser.parse_args()


def main():
    args = parse_args()

    # 1. Load pretrained COCO nano model (free transfer learning)
    model = YOLO(args.weights)

    # 2. Fine-tune on merged pothole + bulk_garbage dataset
    results = model.train(
        data=args.data,
        epochs=args.epochs,
        imgsz=args.imgsz,
        batch=args.batch,
        patience=15,
        project="runs/road_hazard",
        name="yolov8n_2class",
        exist_ok=True,
        # Augmentations helpful for windshield dashcam footage
        hsv_h=0.015,
        hsv_s=0.5,
        hsv_v=0.4,
        degrees=5.0,
        translate=0.1,
        scale=0.4,
        fliplr=0.5,
        mosaic=0.8,
    )

    best_weights = Path(results.save_dir) / "weights" / "best.pt"
    print(f"\nBest weights saved at: {best_weights}")

    # 3. Export to ONNX for onnxruntime-web in the browser (no server GPU needed)
    best_model = YOLO(str(best_weights))
    exported_path = Path(
        best_model.export(
            format="onnx",
            imgsz=args.imgsz,
            simplify=True,
            opset=12,
            dynamic=False,
        )
    )

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    exported_path.replace(out_path)
    print(f"ONNX model ready for web app at: {out_path}")


if __name__ == "__main__":
    main()
