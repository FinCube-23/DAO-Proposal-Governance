-- What the smoke run prints: events per state, admissions per path, observations per source.
\echo '-- dori_events by state'
SELECT state, count(*) AS events FROM dori_events GROUP BY state ORDER BY state;
\echo '-- dori_admissions by path'
SELECT via, count(*) AS admissions,
       count(*) FILTER (WHERE conflict_after_admit) AS conflict_after_admit,
       count(*) FILTER (WHERE jsonb_array_length(missing_sources) > 0) AS with_missing_sources
  FROM dori_admissions GROUP BY via ORDER BY via;
\echo '-- dori_observations by source'
SELECT source, count(*) AS observations FROM dori_observations GROUP BY source ORDER BY source;
