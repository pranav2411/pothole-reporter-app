"""
Merge and balance the downloaded YOLO datasets in 'Dataset Zip/' into a unified
4-class dataset (0: pothole, 1: bulk_garbage, 2: waterlogging, 3: open_manhole).

Usage (local or Google Colab):
    python ml/prepare_dataset.py --zip-dir "Dataset Zip" --out ml/dataset --max-per-class 3500 --make-zip
"""

import argparse
import random
import shutil
import zipfile
from collections import defaultdict
from pathlib import Path

# Mapping: zip filename -> { source_class_id: target_class_id }
# Target classes: 0=pothole, 1=bulk_garbage, 2=waterlogging, 3=open_manhole
DATASET_CONFIG = {
    "DashCam.v22i.yolov8.zip": {0: 0},              # pothole -> 0
    "archive copy.zip": {0: 0},                     # dashcam OBB pothole -> 0 (auto-converted to bbox)
    "Pothole Detection.v1i.yolov8.zip": {0: 0},    # pothole -> 0
    "archive.zip": {0: 0},                         # nid_de_poule -> 0 (skip fissure/manhole/speedbump)
    "Garbage Detection.v7i.yolov8.zip": {0: 1},    # garbage -> 1
    "Waterlogging.v2i.yolov8.zip": {2: 2},         # waterlogging -> 2
    "manhole.v1i.yolov8.zip": {0: 3, 3: 3, 4: 3},  # broke, lose, uncovered -> 3 (skip good/circle)
}

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def collect_samples_from_zip(zip_path: Path, class_map: dict, temp_extract: Path):
    prefix = zip_path.stem.replace(" ", "_").replace(".", "_")[:12]
    extract_dir = temp_extract / prefix
    if extract_dir.exists():
        shutil.rmtree(extract_dir)
    with zipfile.ZipFile(zip_path, "r") as z:
        z.extractall(extract_dir)

    samples = []  # (split, img_path, remapped_lines, primary_target_class)
    for img_path in extract_dir.rglob("*"):
        if img_path.suffix.lower() not in IMAGE_EXTS:
            continue

        # Locate matching label .txt in parallel 'labels' directory
        parts = list(img_path.parts)
        if "images" not in parts:
            continue
        idx = len(parts) - 1 - parts[::-1].index("images")
        lbl_parts = parts.copy()
        lbl_parts[idx] = "labels"
        lbl_path = Path(*lbl_parts).with_suffix(".txt")
        if not lbl_path.exists():
            continue

        remapped = []
        primary_cls = None
        for line in lbl_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            tokens = line.strip().split()
            if len(tokens) < 5:
                continue
            try:
                src_cls = int(float(tokens[0]))
            except ValueError:
                continue
            if src_cls not in class_map:
                continue
            tgt_cls = class_map[src_cls]
            # Convert 9-token OBB/polygon (cls x1 y1 x2 y2 x3 y3 x4 y4) -> 5-token YOLO bbox
            if len(tokens) >= 9:
                try:
                    coords = [float(v) for v in tokens[1:9]]
                    xs, ys = coords[0::2], coords[1::2]
                    x_min, x_max = max(0.0, min(xs)), min(1.0, max(xs))
                    y_min, y_max = max(0.0, min(ys)), min(1.0, max(ys))
                    cx = (x_min + x_max) / 2.0
                    cy = (y_min + y_max) / 2.0
                    w = x_max - x_min
                    h = y_max - y_min
                    if w <= 0.002 or h <= 0.002:
                        continue
                    remapped.append(f"{tgt_cls} {cx:.6f} {cy:.6f} {w:.6f} {h:.6f}")
                except ValueError:
                    continue
            else:
                tokens[0] = str(tgt_cls)
                remapped.append(" ".join(tokens[:5]))
            if primary_cls is None:
                primary_cls = tgt_cls

        if not remapped:
            continue

        lower_path = str(img_path).lower()
        if "/valid/" in lower_path or "/val/" in lower_path:
            split = "val"
        elif "/test/" in lower_path:
            split = "val"
        else:
            split = "train"

        samples.append((split, img_path, remapped, primary_cls, prefix))

    return samples


def main():
    parser = argparse.ArgumentParser(description="Merge & balance 4-class road hazard datasets")
    parser.add_argument("--zip-dir", type=str, default="Dataset Zip", help="Folder containing dataset zips")
    parser.add_argument("--out", type=str, default="ml/dataset", help="Output YOLO dataset directory")
    parser.add_argument("--max-per-class", type=int, default=3500, help="Max train images per class for balanced Colab training")
    parser.add_argument("--make-zip", action="store_true", help="Also create ml/merged_4class_dataset.zip for Colab upload")
    args = parser.parse_args()

    zip_dir = Path(args.zip_dir)
    out_dir = Path(args.out)
    temp_dir = Path("ml/_tmp_extract")

    if out_dir.exists():
        shutil.rmtree(out_dir)
    for split in ["train", "val"]:
        (out_dir / "images" / split).mkdir(parents=True, exist_ok=True)
        (out_dir / "labels" / split).mkdir(parents=True, exist_ok=True)

    by_split_class = defaultdict(list)
    for zip_name, class_map in DATASET_CONFIG.items():
        zp = zip_dir / zip_name
        if not zp.exists():
            print(f"[SKIP] Not found: {zp}")
            continue
        print(f"[READ] {zip_name} ...")
        samples = collect_samples_from_zip(zp, class_map, temp_dir)
        print(f"       Matched {len(samples)} labeled images")
        for s in samples:
            by_split_class[(s[0], s[3])].append(s)

    random.seed(42)
    counts = defaultdict(int)
    for (split, cls_id), items in by_split_class.items():
        random.shuffle(items)
        cap = args.max_per_class if split == "train" else max(400, args.max_per_class // 4)
        selected = items[:cap]
        for idx, (_, img_path, remapped, _, prefix) in enumerate(selected):
            out_name = f"{prefix}_{cls_id}_{idx}{img_path.suffix.lower()}"
            shutil.copy2(img_path, out_dir / "images" / split / out_name)
            (out_dir / "labels" / split / f"{prefix}_{cls_id}_{idx}.txt").write_text("\n".join(remapped))
            counts[(split, cls_id)] += 1

    if temp_dir.exists():
        shutil.rmtree(temp_dir)

    yaml_text = (
        f"path: {out_dir.resolve()}\n"
        "train: images/train\n"
        "val: images/val\n"
        "nc: 4\n"
        "names:\n"
        "  0: pothole\n"
        "  1: bulk_garbage\n"
        "  2: waterlogging\n"
        "  3: open_manhole\n"
    )
    (out_dir / "data.yaml").write_text(yaml_text)

    print("\n=== Final Balanced 4-Class Dataset ===")
    names = {0: "pothole", 1: "bulk_garbage", 2: "waterlogging", 3: "open_manhole"}
    for cls_id, name in names.items():
        print(f"  {cls_id} ({name}): train={counts[('train', cls_id)]}, val={counts[('val', cls_id)]}")

    if args.make_zip:
        zip_out = Path("ml/merged_4class_dataset")
        archive_path = shutil.make_archive(str(zip_out), "zip", str(out_dir))
        print(f"\nCreated Colab-ready archive: {archive_path}")


if __name__ == "__main__":
    main()
