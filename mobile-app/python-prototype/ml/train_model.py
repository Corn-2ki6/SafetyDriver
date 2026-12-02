"""Train, evaluate, and export a Random Forest for the SafetyDriver app."""

import argparse
import json
import sys
from pathlib import Path

import joblib
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import ConfusionMatrixDisplay, classification_report, confusion_matrix
from sklearn.model_selection import StratifiedKFold, cross_val_score, train_test_split


DATA_PATH = Path(__file__).resolve().parent / "data" / "training_data.csv"
OUTPUT_DIR = Path(__file__).resolve().parent / "models"
FEATURE_NAMES = ["ear", "mar", "pitch_dev"]
CLASS_NAMES = ["AWAKE", "EYE_CLOSED", "YAWNING", "HEAD_DROP"]
RANDOM_STATE = 42


def load_training_data(path: Path, *, supplemental: bool = False) -> tuple[np.ndarray, np.ndarray]:
    if not path.is_file():
        raise FileNotFoundError(
            f"Training data not found: {path}\n"
            "Prepare a manually labeled CSV using data/training_data.csv.example as a schema."
        )

    frame = pd.read_csv(path)
    required = FEATURE_NAMES + ["label"]
    missing = [column for column in required if column not in frame.columns]
    if missing:
        raise ValueError(f"CSV is missing required columns: {', '.join(missing)}")
    if frame.empty:
        raise ValueError("Training CSV contains no labeled rows.")

    frame = frame[required].copy()
    frame["label"] = frame["label"].astype("string").str.strip().str.upper()
    invalid_labels = sorted(set(frame["label"].dropna()) - set(CLASS_NAMES))
    if invalid_labels:
        raise ValueError(
            f"Unsupported labels: {', '.join(invalid_labels)}; use {', '.join(CLASS_NAMES)}."
        )
    if frame["label"].isna().any():
        raise ValueError("Training CSV contains rows without a label.")

    for column in FEATURE_NAMES:
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    if frame[FEATURE_NAMES].isna().any().any():
        raise ValueError(
            "Features must be numeric and present on every row; remove incomplete rows "
            "before training."
        )
    if not np.isfinite(frame[FEATURE_NAMES].to_numpy(dtype=float)).all():
        raise ValueError("Training CSV contains non-finite feature values.")
    if (frame[FEATURE_NAMES] < 0).any().any():
        raise ValueError("EAR, MAR, and pitch deviation must be nonnegative.")

    # Bỏ các bộ đặc trưng giống nhau nhưng mang nhãn mâu thuẫn.
    conflicts = frame.groupby(FEATURE_NAMES)["label"].transform("nunique").gt(1)
    rejected = int(conflicts.sum())
    clean = frame.loc[~conflicts].drop_duplicates(subset=FEATURE_NAMES)
    print(f"Excluded {rejected} conflicting rows and {len(frame) - rejected - len(clean)} duplicate rows.")
    counts = clean["label"].value_counts().reindex(CLASS_NAMES, fill_value=0)
    if not supplemental and (counts < 5).any():
        raise ValueError("Need at least five distinct, consistently labeled rows per class.")
    labels = clean["label"].map({label: i for i, label in enumerate(CLASS_NAMES)})
    return clean[FEATURE_NAMES].to_numpy(dtype=float), labels.to_numpy(dtype=int)

def create_model() -> RandomForestClassifier:
    return RandomForestClassifier(
        n_estimators=200,
        max_depth=8,
        min_samples_leaf=3,
        class_weight="balanced",
        random_state=RANDOM_STATE,
        n_jobs=-1,
    )


def export_tree(estimator) -> dict:
    tree = estimator.tree_
    nodes = []
    for index in range(tree.node_count):
        counts = np.asarray(tree.value[index][0], dtype=float)
        total = counts.sum()
        probabilities = (counts / total).tolist() if total > 0 else [0.0] * len(CLASS_NAMES)
        nodes.append(
            {
                "feature": int(tree.feature[index]),
                "threshold": float(tree.threshold[index]),
                "left": int(tree.children_left[index]),
                "right": int(tree.children_right[index]),
                "probabilities": probabilities,
            }
        )
    return {"nodes": nodes}


def export_app_model(model: RandomForestClassifier, path: Path) -> None:
    # Xuất cấu trúc cây để app suy luận trực tiếp từ JSON.
    bundle = {
        "version": 1,
        "features": FEATURE_NAMES,
        "classes": CLASS_NAMES,
        "trees": [export_tree(tree) for tree in model.estimators_],
    }
    path.write_text(
        json.dumps(bundle, separators=(",", ":"), allow_nan=False) + "\n",
        encoding="utf-8",
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extra-train", type=Path, action="append", default=[],
                        help="Supplemental CSV used only for training; repeat for each file")
    parser.add_argument("--output-dir", type=Path, default=OUTPUT_DIR)
    args = parser.parse_args()
    try:
        features, labels = load_training_data(DATA_PATH)
        # Chia tập kiểm thử trước khi đưa các clip bổ sung vào tập train.
        x_train, x_test, y_train, y_test = train_test_split(
            features, labels, test_size=0.2, stratify=labels, random_state=RANDOM_STATE,
        )
        cv = StratifiedKFold(n_splits=3, shuffle=True, random_state=RANDOM_STATE)
        model = create_model()
        model.fit(x_train, y_train)
        if args.extra_train:
            print(f"Baseline holdout accuracy: {model.score(x_test, y_test):.4f}")
            # Compare float32 values because that is the precision the forest uses.
            base_vectors = {tuple(row) for row in features.astype(np.float32)}
            extras = {}
            conflicts = set()
            for path in args.extra_train:
                extra_x, extra_y = load_training_data(path, supplemental=True)
                for row, label in zip(extra_x.astype(np.float32), extra_y):
                    key = tuple(row)
                    if key in base_vectors:
                        continue
                    if key in extras and extras[key] != label:
                        conflicts.add(key)
                    extras[key] = label
            for key in conflicts:
                del extras[key]
            if not extras:
                raise ValueError("No distinct supplemental samples remain.")
            model = create_model()
            model.fit(
                np.concatenate((x_train, np.asarray(list(extras)))),
                np.concatenate((y_train, np.asarray(list(extras.values())))),
            )
            print(f"Added {len(extras)} supplemental samples to training only.")
            print(f"Updated holdout accuracy: {model.score(x_test, y_test):.4f}")
        predictions = model.predict(x_test)
        print(f"Row holdout: {len(y_test)} samples. Participant independence is unknown.")
        print("Test set classification report:")
        print(
            classification_report(
                y_test,
                predictions,
                labels=list(range(len(CLASS_NAMES))),
                target_names=CLASS_NAMES,
                zero_division=0,
            )
        )

        scores = cross_val_score(create_model(), x_train, y_train, cv=cv, scoring="balanced_accuracy")
        print(f"3-fold base-data balanced accuracy: {scores.mean():.3f} +/- {scores.std():.3f}")

        output_dir = args.output_dir
        output_dir.mkdir(parents=True, exist_ok=True)
        matrix = confusion_matrix(y_test, predictions, labels=list(range(len(CLASS_NAMES))))
        display = ConfusionMatrixDisplay(matrix, display_labels=CLASS_NAMES)
        display.plot(cmap="Blues", colorbar=False)
        plt.title("SafetyDriver Random Forest - Confusion Matrix")
        plt.tight_layout()
        plt.savefig(output_dir / "confusion_matrix.png", dpi=150)
        plt.close()

        order = np.argsort(model.feature_importances_)
        _, axis = plt.subplots(figsize=(7, 4))
        axis.barh(np.asarray(FEATURE_NAMES)[order], model.feature_importances_[order])
        axis.set_xlabel("Feature importance")
        axis.set_title("SafetyDriver Random Forest - Feature Importance")
        plt.tight_layout()
        plt.savefig(output_dir / "feature_importance.png", dpi=150)
        plt.close()

        joblib.dump(
            {"model": model, "feature_names": FEATURE_NAMES, "classes": CLASS_NAMES},
            output_dir / "drowsiness_classifier.pkl",
        )
        app_model_path = output_dir / "drowsiness_classifier.generated.json"
        export_app_model(model, app_model_path)
        print(f"Saved Python model and evaluation plots under {output_dir}")
        print(f"Exported on-device model to {app_model_path}")
        return 0
    except (FileNotFoundError, ValueError, OSError, pd.errors.ParserError) as error:
        print(f"Training failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
