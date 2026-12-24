-- Remove deprecated anomaly and simulation permissions (cascades to role_permissions)
DELETE FROM "permissions"
WHERE "name" IN (
  'ANOMALY_READ',
  'ANOMALY_EVALUATE',
  'SIMULATION_READ',
  'SIMULATION_EXECUTE'
);

-- Update FORECAST_READ permission description to include What-if simulations
UPDATE "permissions"
SET "description" = 'Xem dự báo dòng tiền, cạn kiệt ngân sách và mô phỏng What-if',
    "updated_at" = CURRENT_TIMESTAMP
WHERE "name" = 'FORECAST_READ';

-- Remove deprecated ai.anomalies.enabled setting (background anomaly detection is always enabled)
DELETE FROM "system_settings"
WHERE "key" = 'ai.anomalies.enabled';

-- Update ai.forecasting.enabled description to reflect unified Forecasting & What-if Simulations
UPDATE "system_settings"
SET "description" = 'Bật/tắt tính năng Dự báo dòng tiền & Mô phỏng What-if',
    "updated_at" = CURRENT_TIMESTAMP
WHERE "key" = 'ai.forecasting.enabled';
