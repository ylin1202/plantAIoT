"""Train the environmental health scorer on synthetic data.

The labels come from the hand-written formula below, not from measured plants, so
the printed scores only show how closely XGBoost reproduces that formula.

Usage: python ml/train_health_scorer.py [--out DIR] [--force]
Requires: numpy pandas scikit-learn xgboost joblib
"""
import argparse
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score
from sklearn.model_selection import train_test_split


def make_data(n=1200):
    np.random.seed(42)
    soil = np.random.uniform(10, 90, n)
    temp = np.random.uniform(15, 38, n)
    hum = np.random.uniform(30, 90, n)
    score = 5.0 - np.abs(soil - 55.0) * 0.04 - np.abs(temp - 24.0) * 0.07 - np.abs(hum - 65.0) * 0.015
    score = np.clip(score + np.random.normal(0, 0.08, n), 1.0, 5.0)
    return pd.DataFrame({'soil_moisture': soil, 'temperature': temp, 'humidity': hum}), score


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', type=Path, default=Path(__file__).resolve().parent.parent / 'ai-service')
    parser.add_argument('--force', action='store_true', help='replace existing model files')
    args = parser.parse_args()

    files = [args.out / f'tabular_health_scorer.{ext}' for ext in ('joblib', 'json')]
    existing = [str(f) for f in files if f.exists()]
    if existing and not args.force:
        parser.error(f"already exists: {', '.join(existing)} (use --force to replace)")

    X, y = make_data()
    X_train, X_test, y_train, y_test = train_test_split(X, y, test_size=0.2, random_state=42)
    model = xgb.XGBRegressor(n_estimators=150, max_depth=4, learning_rate=0.05, random_state=42)
    model.fit(X_train, y_train)

    pred = model.predict(X_test)
    print(f"R2 {r2_score(y_test, pred):.4f}  RMSE {np.sqrt(mean_squared_error(y_test, pred)):.4f}  "
          f"MAE {mean_absolute_error(y_test, pred):.4f}  (agreement with the formula, not real plant health)")

    args.out.mkdir(parents=True, exist_ok=True)
    joblib.dump(model, files[0])
    model.save_model(files[1])
    print('Saved:', *files)


if __name__ == '__main__':
    main()
