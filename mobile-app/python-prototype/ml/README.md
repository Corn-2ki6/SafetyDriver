# SafetyDriver Random Forest

The CSV uses the Detectiondriver schema:

```csv
ear,mar,pitch_dev,label
```

The frame labels are `AWAKE`, `EYE_CLOSED`, `YAWNING`, and `HEAD_DROP`.
Use the [Detectiondriver training CSV](https://github.com/Tranminhkhoi2912/Detectiondriver/blob/main/data/training_data.csv)
as a reference or put a local copy at `data/training_data.csv`. The CSV and model outputs are ignored by Git.

## Add a labeled clip

Record with consent while stationary. For each clip, keep the first second neutral and face the camera. Then record a single behavior and trim the clip before the next behavior. Keep source clips and intermediate landmarks local. Label clips by observation.

From `python-prototype/vision` with the [vision prototype](../vision/README.md) configured:

```powershell
python run.py --video "D:\local-clips\eye-closed.mp4" --jsonl ../ml/data/clip.jsonl
python ../ml/collect_samples.py ../ml/data/clip.jsonl --label EYE_CLOSED --start-ms 2000
```

Set `--start-ms` to the start of the labeled behavior. The collector calculates
`pitch_dev` as the absolute difference in degrees from the mean pitch in the
first second, skips incomplete frames, and appends one sample at most every
250 ms. Confirm that older data uses equivalent feature calculations before
mixing sources. Import each clip once.

## Train

From `mobile-app`, with CPython 3.12:

```powershell
py -3.12 -m venv .venv-ml
.\.venv-ml\Scripts\python.exe -m pip install -r python-prototype\ml\requirements.txt
.\.venv-ml\Scripts\python.exe python-prototype\ml\train_model.py
```

Training filters exact feature duplicates and excludes feature combinations
with conflicting labels. It uses a stratified 80/20 row split and reports
per-class metrics and a confusion matrix. Adjacent frames may come from the
same recording, so these scores measure performance on held-out rows only.
Use a separately collected dataset to evaluate generalization.

Pass `--extra-train data/samples/clip.csv` once per supplemental CSV to keep
those clips in training and preserve the original row holdout. Use
`--output-dir models/with-video-samples` to keep the previous export available.

Outputs under `models/` include the classifier pickle, forest JSON,
confusion matrix and feature-importance chart. To test a new candidate on
Android, copy the exported JSON to
`src/features/drowsiness/randomForestModel.generated.json` relative to
`mobile-app`. SafetyDriver shows this model's prediction after head-pose
calibration. The existing rules continue to control alerts.
