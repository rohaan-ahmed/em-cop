"""Versioned demonstration settings, shared by detection and UI metadata.

These thresholds are demonstration assumptions, not field-calibrated limits.
The held-out evaluation must never be used to tune this version in place.
"""
THRESHOLD_VERSION = "demo-envelope-v1"
RF_POWER_DBM = -48
RF_FREQUENCY_LOW_MHZ, RF_FREQUENCY_HIGH_MHZ = 1130, 1270
RF_SNR_DB = 9
IR_TEMPERATURE_K = 335
ML_THRESHOLD = -0.08
SPACE_KM, TIME_S, QUIET_S = 8, 12, 6
FRESHNESS_S = 3
GNSS_CN0_DBHZ = 28
GNSS_FIX_AGE_S = 3
GNSS_UNCERTAINTY_KM = 0.5
GNSS_REACQUIRE_S = 3

THRESHOLDS = {
    "version": THRESHOLD_VERSION,
    "basis": "Fixed demonstration envelopes; not operationally calibrated",
    "RF": [
        {"code": "RF_POWER", "label": "Power", "operator": ">", "value": RF_POWER_DBM, "unit": "dBm"},
        {"code": "RF_FREQUENCY", "label": "Frequency", "operator": "outside",
         "value": [RF_FREQUENCY_LOW_MHZ, RF_FREQUENCY_HIGH_MHZ], "unit": "MHz"},
        {"code": "RF_LOW_SNR", "label": "SNR", "operator": "<", "value": RF_SNR_DB, "unit": "dB"},
    ],
    "IR": [
        {"code": "IR_HEAT", "label": "Temperature", "operator": ">", "value": IR_TEMPERATURE_K,
         "unit": "K", "celsius": round(IR_TEMPERATURE_K - 273.15, 2)},
    ],
    "GNSS": [
        {"code": "GNSS_LOW_CN0", "label": "GNSS C/N₀", "operator": "<", "value": GNSS_CN0_DBHZ, "unit": "dB-Hz"},
        {"code": "GNSS_FIX_AGE", "label": "Fix age", "operator": ">", "value": GNSS_FIX_AGE_S, "unit": "s"},
        {"code": "GNSS_UNCERTAINTY", "label": "Position uncertainty", "operator": ">", "value": GNSS_UNCERTAINTY_KM, "unit": "km"},
    ],
}
