"""Append numeric training samples from one independently labeled vision clip."""

import argparse
import csv
import json
import math
from pathlib import Path


DATA_PATH = Path(__file__).resolve().parent / "data" / "training_data.csv"
COLUMNS = ["ear", "mar", "pitch_dev", "label"]


def read_samples(source, label, start_ms, end_ms=None):
    previous = sampled_at = None
    neutral_samples = []
    with source.open(encoding="utf-8") as stream:
        for line in stream:
            frame = json.loads(line)
            timestamp = frame["timestampMs"]
            if type(timestamp) is not int or timestamp < 0:
                raise ValueError("Expected integer nonnegative timestamps.")
            if previous is not None and timestamp <= previous:
                raise ValueError("Timestamps must increase within a single clip.")
            if end_ms is not None and timestamp >= end_ms:
                break
            previous = timestamp
            if frame["status"] != "FACE_DETECTED":
                continue
            features = frame["features"]
            ear, mar, pitch = features["ear"], features["mar"], features["pitchDeg"]
            if not all(type(value) in (int, float) and math.isfinite(value) for value in (ear, mar, pitch)):
                continue
            if ear < 0 or mar < 0:
                continue
            # Giây đầu dùng để lấy góc đầu tham chiếu cho clip.
            if timestamp < 1000:
                neutral_samples.append(pitch)
                continue
            if timestamp < start_ms:
                continue
            if not neutral_samples:
                raise ValueError("No valid neutral pose in the first second of the clip.")
            # Chỉ lấy tối đa một mẫu mỗi 250 ms để giảm số khung gần nhau.
            if sampled_at is None or timestamp - sampled_at >= 250:
                sampled_at = timestamp
                yield ear, mar, abs(pitch - sum(neutral_samples) / len(neutral_samples)), label

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("jsonl", type=Path)
    parser.add_argument("--label", required=True, choices=("AWAKE", "EYE_CLOSED", "YAWNING", "HEAD_DROP"))
    parser.add_argument("--start-ms", type=int, default=1000, help="Start of the labeled segment")
    parser.add_argument("--end-ms", type=int, help="Exclusive end of the labeled segment")
    parser.add_argument("--output", type=Path, default=DATA_PATH)
    args = parser.parse_args()
    if args.start_ms < 1000:
        parser.error("Reserve the first second for neutral pose.")
    if args.end_ms is not None and args.end_ms <= args.start_ms:
        parser.error("End must be after the start of the labeled segment.")
    try:
        rows = list(read_samples(args.jsonl, args.label, args.start_ms, args.end_ms))
        if not rows:
            raise ValueError("Clip contains no valid EAR, MAR and pitch samples after the baseline.")
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("a+", newline="", encoding="utf-8") as stream:
            stream.seek(0)
            header = next(csv.reader(stream), None)
            if header is not None and header != COLUMNS:
                raise ValueError("Output CSV header does not match the current schema.")
            stream.seek(0, 2)
            writer = csv.writer(stream)
            if header is None:
                writer.writerow(COLUMNS)
            writer.writerows(rows)
        print(f"Appended {len(rows)} samples to {args.output}")
    except (OSError, TypeError, KeyError, ValueError) as error:
        parser.exit(1, f"Collection failed: {error}\n")


if __name__ == "__main__":
    main()
