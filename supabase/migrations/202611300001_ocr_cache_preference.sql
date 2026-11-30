alter table public.argus_runs
  add column reuse_saved_ocr boolean not null default true,
  add constraint argus_fresh_ocr_requires_consent check (reuse_saved_ocr or allow_cloud);
