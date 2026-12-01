-- מדרכות לכל רחוב: מדידה אחת במאגר המרכזי של אשדוד (ASHDODMAP), לשימוש כל האפליקציות.
-- מקור: שכבת המדרכות העירונית (shchuna_gis_features, layer = 'sidewalks', Sidewalks_82021_polylgon.shp, סקר 08.2021),
-- וזכות הדרך (layer = 'street_widths', השדה width). הטלה: רשת ישראל החדשה (EPSG:2039), במטרים.
--
-- השיטה, לכל קו רחוב:
-- 1. מסדרון: חצי זכות הדרך ועוד 2 מ' לכל צד (ברירת מחדל 12 מ', תקרה 25 מ').
-- 2. כיסוי: איזה חלק מאורך הרחוב עובר ליד פוליגון מדרכה מהסקר.
-- 3. רוחב מדרכות כולל (שני הצדדים יחד) = שטח המדרכות בתוך המסדרון, חלקי האורך המכוסה.
-- 4. חלק המדרכה מזכות הדרך = הרוחב הכולל חלקי רוחב זכות הדרך.
-- סטטוס: measured (כיסוי 60% ומעלה), partial (25% עד 60%, נמדד רק הקטע המכוסה), not_surveyed (מתחת ל-25%).
-- הסקר לא כיסה את כל העיר. רחוב שלא נסקר לא מקבל אפס: אין מדידה, ולכן אין מה להשוות לרחובות שנמדדו.

create or replace function public.gis_sidewalk_measure(line geometry, street_code int default null)
returns jsonb language sql stable set search_path = public, extensions as $$
  with l as (select ST_Force2D(case when ST_SRID(line) = 2039 then line else ST_Transform(line, 2039) end) g),
  rw as (
    select percentile_cont(0.5) within group (order by (f.props->>'width')::numeric) w
    from shchuna_gis_features f, l
    where f.layer = 'street_widths' and f.props->>'width' ~ '^[0-9]+(\.[0-9]+)?$'
      and ((street_code is not null and (f.props->>'code')::int = street_code and ST_DWithin(f.geom, l.g, 60))
        or (street_code is null and ST_DWithin(f.geom, l.g, 15)))
  ),
  p as (select l.g, rw.w row_w, least(25, coalesce(rw.w / 2 + 2, 12)) d, ST_Length(l.g) len from l, rw),
  sw as (select ST_Union(f.geom) u from shchuna_gis_features f, p where f.layer = 'sidewalks' and ST_DWithin(f.geom, p.g, p.d)),
  m as (
    select p.len, p.row_w, p.d,
      coalesce(ST_Length(ST_Intersection(p.g, ST_Buffer(sw.u, p.d))), 0) cov_len,
      coalesce(ST_Area(ST_Intersection(sw.u, ST_Buffer(p.g, p.d, 'endcap=flat'))), 0) area
    from p, sw
  )
  select jsonb_strip_nulls(jsonb_build_object(
    'status', case when len = 0 then 'not_surveyed' when cov_len / len >= 0.6 then 'measured' when cov_len / len >= 0.25 then 'partial' else 'not_surveyed' end,
    'coverage', round((case when len = 0 then 0 else cov_len / len end)::numeric, 2),
    'width', case when len > 0 and cov_len / len >= 0.25 then round((area / cov_len)::numeric, 1) end,
    'row', round(row_w::numeric, 1),
    'share', case when len > 0 and cov_len / len >= 0.25 and row_w > 0 then round(least(1, area / cov_len / row_w)::numeric, 2) end,
    'measured_len', round(cov_len::numeric),
    'source', 'סקר המדרכות העירוני, 08.2021'
  ))
  from m;
$$;
grant execute on function public.gis_sidewalk_measure(geometry, int) to anon, authenticated;

-- טבלה מרכזית: רחוב לפי סמל רחוב עירוני (gis_segments.code), לכל האפליקציות.
create table if not exists public.gis_street_sidewalk (
  code int primary key,
  name text,
  status text not null check (status in ('measured', 'partial', 'not_surveyed')),
  coverage numeric,
  width_m numeric,          -- רוחב מדרכות כולל, שני הצדדים יחד
  row_m numeric,            -- רוחב זכות הדרך
  share numeric,            -- חלק המדרכה מזכות הדרך, 0 עד 1
  measured_len_m numeric,
  reason text,              -- למה לא נמדד, במילים
  source text,
  computed_at timestamptz default now()
);
alter table public.gis_street_sidewalk enable row level security;
drop policy if exists gis_street_sidewalk_read on public.gis_street_sidewalk;
create policy gis_street_sidewalk_read on public.gis_street_sidewalk for select to anon, authenticated using (true);

create or replace function public.gis_street_sidewalk_refresh()
returns int language plpgsql security definer set search_path = public, extensions as $$
declare n int;
begin
  delete from gis_street_sidewalk;
  insert into gis_street_sidewalk(code, name, status, coverage, width_m, row_m, share, measured_len_m, reason, source)
  select s.code, s.name, j->>'status', (j->>'coverage')::numeric, (j->>'width')::numeric, (j->>'row')::numeric,
    (j->>'share')::numeric, (j->>'measured_len')::numeric,
    case j->>'status'
      when 'not_surveyed' then 'סקר המדרכות העירוני (08.2021) לא כלל את הרחוב הזה. אין מדידה, ולכן אין מה להשוות לרחובות שנמדדו. זה לא אומר שאין בו מדרכה.'
      when 'partial' then 'הסקר כיסה רק חלק מהרחוב. הרוחב מחושב על הקטע שנסקר בלבד.'
    end,
    j->>'source'
  from (
    select code::int code, max(name) name, gis_sidewalk_measure(ST_Union(ST_Transform(geom, 2039)), code::int) j
    from gis_segments where code ~ '^[0-9]+$' group by code
  ) s;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.gis_street_sidewalk_refresh() from anon, authenticated, public;

select public.gis_street_sidewalk_refresh();

update shchuna_gis_layers set note = 'סקר 08.2021, מכסה רק חלק מהעיר (מרכז ודרום-מערב). מדידה לכל רחוב: הטבלה gis_street_sidewalk (סמל רחוב, סטטוס, רוחב מדרכות כולל, חלק מזכות הדרך, וסיבה כשלא נמדד), והפונקציה gis_sidewalk_measure(line, code) לכל קו.'
where id = 'sidewalks';
