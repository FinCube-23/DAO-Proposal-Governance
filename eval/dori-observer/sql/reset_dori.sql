-- Empties the DORI observer's three tables and nothing else.
-- Run it only while the observer is stopped (npm run dori:observer:reset checks).
TRUNCATE TABLE dori_admissions, dori_observations, dori_events;
