# -*- coding: utf-8 -*-
"""按日期生成光伏支路 5 分钟汇总，或按查询A/查询B 导出 CSV（不再更新 string_cv）。

链路（幂等，可重复执行）：
  1) pv_string_branch_5min 当日分区兜底（pv_string_branch_5min_ensure_partition）
  2) 从 pv_string_branch 聚合当日 10:00-16:00 写入 pv_string_branch_5min（ON CONFLICT 覆盖）
  3) ANALYZE pv_string_branch_5min

汇总口径与 pv_string_branch.sql 保持一致：
  - 剔除 |point_value| <= 1（含 0、±1）；zero_cnt 仅计数，不参与均值
  - 支路均值 |i_avg| > 1（不设上限）、单桶有效采样 >= 3
  - 剔除 pv_inverter_branch_abnormal 已标记的逆变器+支路

查询A（--export-csv）：支路 × 5 分钟快照明细，可用 --start/--end 缩小区间。
查询B（--export-b-csv）：与查询A 同粒度（一行 = 一个 5 分钟快照 × 支路），固定 4 个窗口。
  列 = 时间戳（5 分钟快照）+ 查询A 的电流/偏差率列 + 下列指标：
  偏差率变化速率 = (所属 1 小时窗口末快照 dev_pct − 首快照 dev_pct) / 实际间隔分钟数 × 60（%/h），
    窗口内有效快照少于 3 个时为空（同一窗口内各行同值）；
  20分钟相对极差 = 本行所在 20 分钟块 (块内支路电流 max−min) / 块内组均值 × 100；
  报警类型 ①~⑤（可多条并存，如 ①⑤），报警值按 ①→⑤ 顺序用 | 拼接：
    ① 10%≤本行偏差率<100% 或 ≤-5%    ② 所属小时窗口速率=0 且 dev 最大=最小（死值）
    ③ 本行 20 分钟相对极差≥20%       ④ 本行偏差率≥100%
    ⑤ -5%<本行偏差率<0 或 5%<本行偏差率<10%
  low_current 快照保留（偏差率/极差为空），不参与偏差异常判定。

查询C（--export-c-csv）：在查询B 基础上按报警类型聚合，统计 4 个 1 小时窗口内
  每个"报警类型 × 支路"的报警次数，每个分组只保留 |报警值| 最大的一行。
  行粒度 = 时间段 × 公司 × 场站 × 组串编号 × 逆变器ID × 支路编号 × 报警类型（①~⑤ 分开计）。
  列 = 查询B 的 13 列（首列改为 时间段 = 1 小时窗口标签，如 2026-12-03 10-11）
       + 报警最大值（保留原符号，按 |报警值| 最大挑选）+ 报警次数。

用法：
  python pv_string_cv_refresh.py 2026-11-12                 # 生成当日 5 分钟汇总
  python pv_string_cv_refresh.py 2026-11-12 --export-csv     # 查询A 明细 -> pv_queryA_20261112.csv，不改库
  python pv_string_cv_refresh.py 2026-11-12 --export-csv --start 10 --end 11   # 只导出 10:00-11:00
  python pv_string_cv_refresh.py 2026-11-12 --export-b-csv   # 查询B 汇总 -> pv_queryB_20261112.csv，不改库
  python pv_string_cv_refresh.py 2026-11-12 --export-b-csv "D:/data/b.csv"     # 指定输出路径
  python pv_string_cv_refresh.py 2026-11-12 --export-c-csv   # 查询C 报警次数统计 -> 光伏偏差率统计_20261112.csv
  注：--export-csv / --export-b-csv / --export-c-csv 三者互斥；导出 CSV 均为 UTF-8 BOM，Excel 可直接打开。
"""
import argparse
import codecs
import json
import os
import time
from datetime import datetime

import psycopg2

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, 'data_config.json')
PG_CONN_ENV = 'PG_CONN_STR'

# 采集窗口（与 pv_string_branch.sql 的 4 个窗口一致，左闭右开）
WINDOWS = [('10:00:00', '11:00:00'),
           ('12:00:00', '13:00:00'),
           ('14:00:00', '15:00:00'),
           ('15:00:00', '16:00:00')]
DAY_START, DAY_END = '10:00:00', '16:00:00'

BRANCH_RE = r'^STRING_BRANCH([1-9]|[1-3][0-9]|40)_A$'


def load_pg_conn():
    conn_str = os.environ.get(PG_CONN_ENV, '').strip()
    if conn_str:
        return conn_str
    with open(CONFIG_PATH, encoding='utf-8') as f:
        conn_str = (json.load(f).get('pgConnStr') or '').strip()
    if not conn_str:
        raise RuntimeError(f'{CONFIG_PATH} 缺少 pgConnStr，或设置环境变量 {PG_CONN_ENV}')
    return conn_str


def ts(day, hms):
    """生成显式东八区时间字面量，例如 2026-11-12 10:00:00+08。"""
    return f"TIMESTAMPTZ '{day} {hms}+08'"


def window_clause(day, col):
    """4 个采集窗口的 OR 条件。"""
    parts = [f"({col} >= {ts(day, s)} AND {col} < {ts(day, e)})" for s, e in WINDOWS]
    return '\n         OR '.join(parts)


def parse_hms(text):
    """把 10 / 10:00 / 10:00:00 统一成 HH:MM:SS。"""
    parts = str(text).strip().split(':')
    if not 1 <= len(parts) <= 3:
        raise ValueError(f'时间格式错误: {text}，示例 10 或 10:30 或 10:30:00')
    try:
        h, m, s = [int(x) for x in (parts + ['0', '0'][len(parts) - 1:])[:3]]
    except ValueError:
        raise ValueError(f'时间格式错误: {text}，应为 小时[:分钟[:秒]]') from None
    if not (0 <= h <= 23 and 0 <= m <= 59 and 0 <= s <= 59):
        raise ValueError(f'时间超出范围: {text}')
    return f'{h:02d}:{m:02d}:{s:02d}'


def range_clause(day, col, start, end):
    """自定义时间区间（左闭右开）。"""
    return f'{col} >= {ts(day, start)} AND {col} < {ts(day, end)}'


def ensure_partition(cur, day):
    cur.execute('SELECT pv_string_branch_5min_ensure_partition(%s::date)', (day,))
    return cur.fetchone()[0]


def refresh_5min(cur, day):
    """从秒级原始表聚合当日 10:00-16:00，UPSERT 到 5 分钟汇总表。"""
    sql = f"""
    INSERT INTO pv_string_branch_5min AS t
    SELECT device_id, point_code, bucket, sample_cnt, zero_cnt, i_avg, sec_max, sec_min
    FROM (
        SELECT device_id,
               point_code,
               to_timestamp(floor(extract(epoch FROM ts) / 300) * 300) AS bucket,
               count(*) FILTER (WHERE abs(point_value) > 1) AS sample_cnt,
               count(*) FILTER (WHERE point_value  = 0)     AS zero_cnt,
               avg(point_value) FILTER (WHERE abs(point_value) > 1) AS i_avg,
               max(point_value) FILTER (WHERE abs(point_value) > 1) AS sec_max,
               min(point_value) FILTER (WHERE abs(point_value) > 1) AS sec_min
        FROM pv_string_branch
        WHERE ts >= {ts(day, DAY_START)}
          AND ts <  {ts(day, DAY_END)}
          AND point_code ~ '{BRANCH_RE}'
        GROUP BY 1, 2, 3
    ) s
    ON CONFLICT (device_id, point_code, bucket) DO UPDATE SET
        sample_cnt = EXCLUDED.sample_cnt,
        zero_cnt   = EXCLUDED.zero_cnt,
        i_avg      = EXCLUDED.i_avg,
        sec_max    = EXCLUDED.sec_max,
        sec_min    = EXCLUDED.sec_min
    """
    cur.execute(sql)
    return cur.rowcount


def build_query_a_detail_sql(day, start=None, end=None):
    """pv_string_branch.sql §3 查询A：支路 × 5 分钟快照明细。

    start/end 为空时用 4 个采集窗口；否则用 [start, end) 单区间。
    """
    if start and end:
        bucket_filter = range_clause(day, 'bucket', start, end)
    else:
        bucket_filter = f"bucket >= {ts(day, DAY_START)}\n          AND bucket <  {ts(day, DAY_END)}\n          AND ({window_clause(day, 'bucket')})"
    return f"""
    WITH ex AS (
        SELECT DISTINCT
            upper(inverter_id)                                                    AS dev_key,
            'STRING_BRANCH' || substring(branch_name FROM '支路([0-9]+)') || '_A' AS point_code
        FROM pv_inverter_branch_abnormal
        WHERE branch_name ~ '支路[0-9]+'
    ),
    br AS (
        SELECT
            device_id,
            point_code,
            bucket      AS snap,
            i_avg       AS i,
            sample_cnt  AS n,
            zero_cnt
        FROM pv_string_branch_5min b
        WHERE {bucket_filter}
          AND i_avg IS NOT NULL
          AND abs(i_avg) > 1
          AND sample_cnt >= 3
          AND NOT EXISTS (
                SELECT 1 FROM ex
                WHERE ex.dev_key = b.device_id AND ex.point_code = b.point_code
          )
    ),
    ds AS (
        SELECT
            device_id,
            snap,
            avg(i)         AS i_mean,
            stddev_samp(i) AS i_std,
            count(*)       AS branch_cnt,
            min(i)         AS i_min,
            max(i)         AS i_max,
            CASE WHEN count(*) >= 2 AND abs(avg(i)) >= 0.5
                 THEN NULL ELSE 'low_current' END AS snap_flag
        FROM br
        GROUP BY device_id, snap
    ),
    bs AS (
        SELECT
            b.device_id,
            b.point_code,
            b.snap,
            b.i,
            b.zero_cnt,
            d.i_mean,
            d.i_std,
            d.branch_cnt,
            d.i_min,
            d.i_max,
            d.snap_flag,
            CASE WHEN d.snap_flag IS NULL
                 THEN (b.i - d.i_mean) / d.i_mean * 100 END AS dev_pct,
            CASE WHEN d.snap_flag IS NULL
                 THEN d.i_std / d.i_mean * 100 END          AS cv_pct,
            CASE WHEN d.snap_flag IS NULL
                 THEN (d.i_max - d.i_min) / d.i_mean * 100 END AS range_pct
        FROM br b
        JOIN ds d USING (device_id, snap)
    ),
    st AS (
        SELECT station_id, station_name, region_company_name
        FROM pv_station_info
        WHERE constituent_name = '国电电力'
        GROUP BY station_id, station_name, region_company_name
    ),
    si AS (
        SELECT DISTINCT ON (upper(inverter_id))
               upper(inverter_id) AS dev_key,
               station_id,
               inverter_name
        FROM pv_station_invert
        WHERE inverter_id IS NOT NULL
          AND inverter_id <> ''
        ORDER BY upper(inverter_id), station_id, inverter_name
    )
    SELECT
        bs.snap AT TIME ZONE 'Asia/Shanghai'                            AS "时间戳",
        st.region_company_name                                          AS "公司",
        st.station_name                                                 AS "场站",
        si.inverter_name                                                AS "组串编号",
        bs.device_id                                                    AS "逆变器ID",
        bs.point_code                                                   AS "支路编号",
        round(bs.i::numeric, 3)                                         AS "支路电流",
        round(bs.i_mean::numeric, 3)                                    AS "组串平均电流",
        round(bs.dev_pct::numeric, 2)                                   AS "单支路当前偏差率(%)",
        round(bs.cv_pct::numeric, 2)                                    AS "组串整体偏差率(%)",
        round(bs.range_pct::numeric, 2)                                 AS "组串电流相对极差(%)"
    FROM bs
    LEFT JOIN si ON si.dev_key = bs.device_id
    LEFT JOIN st ON st.station_id = si.station_id
    ORDER BY
        st.region_company_name,
        st.station_name,
        si.inverter_name,
        bs.device_id,
        bs.snap,
        substring(bs.point_code FROM 'STRING_BRANCH([0-9]+)_A')::int
    """


def export_query_a_csv(cur, day, path, start=None, end=None):
    """按 §3 查询A 导出 CSV（UTF-8 BOM），返回数据行数。"""
    with open(path, 'wb') as f:
        f.write(codecs.BOM_UTF8)
        cur.copy_expert(
            'COPY (' + build_query_a_detail_sql(day, start, end) + ') '
            "TO STDOUT WITH (FORMAT csv, HEADER true)", f)
    with open(path, 'rb') as f:
        return sum(1 for _ in f) - 1


def build_query_b_detail_sql(day):
    """查询B：与查询A 同粒度的支路快照明细，附带 1 小时级/20 分钟级指标与报警。

    口径：
      - 行粒度与查询A 完全一致：一行 = 一个 5 分钟快照 × 支路（含 low_current 行）
      - 列 = 时间段（1 小时窗口标签）+ 查询A 的电流/偏差率列 + 速率/20分钟极差/报警
      - 偏差率变化速率 = (所属小时窗口末快照 dev_pct − 首快照 dev_pct) / 实际间隔分钟 × 60，%/h；
        窗口内有效快照少于 3 个时为空（同一窗口内各行同值）
      - 20分钟相对极差 = 本行所在 20 分钟块 (块内支路电流 max−min) / 块内组均值 × 100
      - 报警（可并存，类型拼接 ①⑤，报警值按 ①→⑤ 用 | 拼接）：
          ① 绝对值：10% <= 本行 dev_pct < 100%，或 <= -5%          报警值 = 本行 dev_pct
          ② 死值：所属小时窗口速率为 0 且窗口内 dev 最大 = 最小     报警值 = 窗口末值 dev_pct
          ③ 突变：本行所在 20 分钟块相对极差 >= 20%                报警值 = 该相对极差
          ④ 超限：本行 dev_pct >= 100%                             报警值 = 本行 dev_pct
          ⑤ 轻度：-5% < 本行 dev_pct < 0，或 5% < 本行 dev_pct < 10  报警值 = 本行 dev_pct
    """
    bucket_filter = (f"bucket >= {ts(day, DAY_START)}\n"
                     f"  AND bucket <  {ts(day, DAY_END)}\n"
                     f"  AND ({window_clause(day, 'bucket')})")
    return f"""
    WITH ex AS (
        SELECT DISTINCT
            upper(inverter_id)                                                    AS dev_key,
            'STRING_BRANCH' || substring(branch_name FROM '支路([0-9]+)') || '_A' AS point_code
        FROM pv_inverter_branch_abnormal
        WHERE branch_name ~ '支路[0-9]+'
    ),
    br AS (
        SELECT
            device_id,
            point_code,
            bucket      AS snap,
            i_avg       AS i,
            sample_cnt  AS n,
            zero_cnt
        FROM pv_string_branch_5min b
        WHERE {bucket_filter}
          AND i_avg IS NOT NULL
          AND abs(i_avg) > 1
          AND sample_cnt >= 3
          AND NOT EXISTS (
                SELECT 1 FROM ex
                WHERE ex.dev_key = b.device_id AND ex.point_code = b.point_code
          )
    ),
    ds AS (
        SELECT
            device_id,
            snap,
            avg(i)         AS i_mean,
            stddev_samp(i) AS i_std,
            count(*)       AS branch_cnt,
            min(i)         AS i_min,
            max(i)         AS i_max,
            CASE WHEN count(*) >= 2 AND abs(avg(i)) >= 0.5
                 THEN NULL ELSE 'low_current' END AS snap_flag
        FROM br
        GROUP BY device_id, snap
    ),
    bs AS (
        SELECT
            b.device_id,
            b.point_code,
            b.snap,
            b.i,
            d.i_mean,
            b.zero_cnt,
            d.snap_flag,
            CASE WHEN d.snap_flag IS NULL
                 THEN (b.i - d.i_mean) / d.i_mean * 100 END AS dev_pct,
            CASE WHEN d.snap_flag IS NULL
                 THEN d.i_std / d.i_mean * 100 END          AS cv_pct,
            CASE WHEN d.snap_flag IS NULL
                 THEN (d.i_max - d.i_min) / d.i_mean * 100 END AS range_pct
        FROM br b
        JOIN ds d USING (device_id, snap)
    ),
    st AS (
        SELECT station_id, station_name, region_company_name
        FROM pv_station_info
        WHERE constituent_name = '国电电力'
        GROUP BY station_id, station_name, region_company_name
    ),
    si AS (
        SELECT DISTINCT ON (upper(inverter_id))
               upper(inverter_id) AS dev_key,
               station_id,
               inverter_name
        FROM pv_station_invert
        WHERE inverter_id IS NOT NULL
          AND inverter_id <> ''
        ORDER BY upper(inverter_id), station_id, inverter_name
    ),
    base AS (
        SELECT
            CASE extract(hour FROM b.snap AT TIME ZONE 'Asia/Shanghai')
                WHEN 10 THEN '{day} 10-11'
                WHEN 12 THEN '{day} 12-13'
                WHEN 14 THEN '{day} 14-15'
                WHEN 15 THEN '{day} 15-16'
            END AS period,
            st.region_company_name AS company,
            st.station_name        AS station,
            si.inverter_name       AS inverter_name,
            b.device_id,
            b.point_code,
            b.snap,
            b.dev_pct,
            b.cv_pct,
            b.range_pct,
            b.i,
            b.i_mean,
            to_timestamp(floor(extract(epoch FROM b.snap) / 1200) * 1200) AS block_20m
        FROM bs b
        JOIN si ON si.dev_key = b.device_id
        JOIN st ON st.station_id = si.station_id
    ),
    hw AS (
        SELECT *,
            first_value(dev_pct) OVER w AS dev_pct_first,
            last_value(dev_pct)  OVER w AS dev_pct_last,
            first_value(snap)    OVER w AS snap_first,
            last_value(snap)     OVER w AS snap_last,
            min(dev_pct)         OVER w AS dev_min,
            max(dev_pct)         OVER w AS dev_max,
            count(dev_pct)       OVER w AS dev_cnt
        FROM base
        WHERE dev_pct IS NOT NULL
        WINDOW w AS (
            PARTITION BY period, device_id, point_code
            ORDER BY snap
            ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
        )
    ),
    hr AS (
        SELECT
            period, device_id, point_code,
            max(dev_pct_last)                                        AS dev_last,
            max(dev_max)                                             AS dev_max,
            max(dev_min)                                             AS dev_min,
            max(dev_cnt)                                             AS dev_cnt,
            max(dev_pct_last) - max(dev_pct_first)                   AS dev_delta,
            extract(epoch FROM max(snap_last) - min(snap_first)) / 60 AS span_min
        FROM hw
        GROUP BY 1, 2, 3
    ),
    blk AS (
        SELECT
            period, device_id, point_code, block_20m,
            max(i) AS blk_i_max,
            min(i) AS blk_i_min,
            count(DISTINCT snap) AS snap_cnt
        FROM base
        WHERE dev_pct IS NOT NULL
        GROUP BY 1, 2, 3, 4
    ),
    blk_mean AS (
        SELECT period, device_id, block_20m, avg(i_mean) AS blk_mean_i
        FROM (
            SELECT DISTINCT period, device_id, snap, i_mean, block_20m
            FROM base
            WHERE dev_pct IS NOT NULL
        ) s
        GROUP BY 1, 2, 3
    ),
    blkdev AS (
        SELECT
            b.period, b.device_id, b.point_code, b.block_20m,
            CASE WHEN b.snap_cnt >= 2 AND abs(m.blk_mean_i) >= 0.5
                 THEN (b.blk_i_max - b.blk_i_min) / m.blk_mean_i * 100 END AS range20_pct
        FROM blk b
        JOIN blk_mean m USING (period, device_id, block_20m)
    ),
    al AS (
        SELECT
            s.period,
            s.company,
            s.station,
            s.inverter_name,
            s.device_id,
            s.point_code,
            s.snap,
            s.i,
            s.i_mean,
            s.dev_pct,
            s.cv_pct,
            h.dev_last                                             AS hour_dev_last,
            CASE WHEN h.span_min > 0 AND h.dev_cnt >= 3
                 THEN round((h.dev_delta / h.span_min * 60)::numeric, 1) END AS rate_h,
            round(d.range20_pct::numeric, 2)                       AS range20,
            COALESCE((s.dev_pct >= 10 AND s.dev_pct < 100) OR s.dev_pct <= -5, false) AS a1,
            COALESCE(h.span_min > 0 AND h.dev_delta = 0
                     AND h.dev_max = h.dev_min AND h.dev_cnt >= 2, false)        AS a2,
            COALESCE(d.range20_pct >= 20, false)                                AS a3,
            COALESCE(s.dev_pct >= 100, false)                                   AS a4,
            COALESCE((s.dev_pct > -5 AND s.dev_pct < 0)
                     OR (s.dev_pct > 5 AND s.dev_pct < 10), false)              AS a5
        FROM base s
        LEFT JOIN hr h
               ON h.period = s.period
              AND h.device_id = s.device_id
              AND h.point_code = s.point_code
        LEFT JOIN blkdev d
               ON d.period = s.period
              AND d.device_id = s.device_id
              AND d.point_code = s.point_code
              AND d.block_20m = s.block_20m
    )
    SELECT
        al.snap AT TIME ZONE 'Asia/Shanghai'                AS "时间戳",
        al.company                                          AS "公司",
        al.station                                          AS "场站",
        al.inverter_name                                    AS "组串编号",
        al.device_id                                        AS "逆变器ID",
        al.point_code                                       AS "支路编号",
        round(al.i::numeric, 3)                             AS "支路电流",
        round(al.i_mean::numeric, 3)                        AS "组串平均电流",
        round(al.dev_pct::numeric, 2)                       AS "单支路当前偏差率(%)",
        round(al.cv_pct::numeric, 2)                        AS "整体偏差率(%)",
        al.rate_h                                           AS "偏差率变化速率(%/h)",
        al.range20                                          AS "20分钟相对极差(%)",
        NULLIF(concat_ws('|',
            CASE WHEN al.a1 THEN '①绝对值报警' END,
            CASE WHEN al.a2 THEN '②死值校验' END,
            CASE WHEN al.a3 THEN '③突变报警' END,
            CASE WHEN al.a4 THEN '④超限异常' END,
            CASE WHEN al.a5 THEN '⑤轻度异常' END), '')      AS "报警类型",
        concat_ws('|',
            CASE WHEN al.a1 THEN round(al.dev_pct::numeric, 2)::text END,
            CASE WHEN al.a2 THEN round(al.hour_dev_last::numeric, 2)::text END,
            CASE WHEN al.a3 THEN al.range20::text END,
            CASE WHEN al.a4 THEN round(al.dev_pct::numeric, 2)::text END,
            CASE WHEN al.a5 THEN round(al.dev_pct::numeric, 2)::text END) AS "报警值"
    FROM al
    ORDER BY
        CASE al.period
            WHEN '{day} 10-11' THEN 1
            WHEN '{day} 12-13' THEN 2
            WHEN '{day} 14-15' THEN 3
            WHEN '{day} 15-16' THEN 4
        END,
        al.company,
        al.station,
        al.inverter_name,
        al.device_id,
        al.snap,
        substring(al.point_code FROM 'STRING_BRANCH([0-9]+)_A')::int
    """


def export_query_b_csv(cur, day, path):
    """按查询B 导出 CSV（UTF-8 BOM），返回数据行数。"""
    # PG12 下 planner 可能把 base⟕hr⟕blkdev 连接估成 1 行而选 Nested Loop + Join Filter
    # （内层 Aggregate/WindowAgg 随外层每行整体重算，O(N×M) 卡死数十分钟）；
    # 会话级禁用 NestLoop 强制 Hash/Merge Join，几秒即可完成。
    cur.execute('SET enable_nestloop = off')
    with open(path, 'wb') as f:
        f.write(codecs.BOM_UTF8)
        cur.copy_expert(
            'COPY (' + build_query_b_detail_sql(day) + ') '
            "TO STDOUT WITH (FORMAT csv, HEADER true)", f)
    cur.execute('RESET enable_nestloop')
    with open(path, 'rb') as f:
        return sum(1 for _ in f) - 1


def build_query_c_sql(day):
    """查询C：在查询B 基础上按 报警类型 × 支路 × 1 小时窗口 聚合。

    口径：
      - 只统计有报警的行；报警类型为复合值（如 ③|⑤）时按 ①~⑤ 拆开分别计数，
        同一行触发多个报警则在每个报警分组里各计一次
      - 分组键 = 小时窗口 + 公司 + 场站 + 组串编号 + 逆变器ID + 支路编号 + 报警类型
      - 每个分组只保留 |报警值| 最大的一行（并列时取时间最早），报警值保留原符号
      - 报警次数 = 该分组内的行数（即该报警在该小时窗口内出现的次数）
    """
    detail = build_query_b_detail_sql(day)
    part = ('x.period, x."公司", x."场站",\n'
            '              x."组串编号", x."逆变器ID", x."支路编号", x.alarm_tag')
    return f"""
    WITH b AS (
{detail}
    ),
    x AS (
        SELECT
            CASE extract(hour FROM b."时间戳")
                WHEN 10 THEN '{day} 10-11'
                WHEN 12 THEN '{day} 12-13'
                WHEN 14 THEN '{day} 14-15'
                WHEN 15 THEN '{day} 15-16'
            END AS period,
            b."时间戳", b."公司", b."场站", b."组串编号", b."逆变器ID", b."支路编号",
            b."支路电流", b."组串平均电流", b."单支路当前偏差率(%)",
            b."整体偏差率(%)", b."偏差率变化速率(%/h)", b."20分钟相对极差(%)",
            t.alarm_tag, t.alarm_val
        FROM b
        CROSS JOIN LATERAL unnest(
            string_to_array(b."报警类型", '|'),
            string_to_array(b."报警值", '|')
        ) AS t(alarm_tag, alarm_val)
        WHERE b."报警类型" IS NOT NULL
    ),
    rk AS (
        SELECT
            x.*,
            count(*) OVER (PARTITION BY {part}) AS alarm_cnt,
            row_number() OVER (
                PARTITION BY {part}
                ORDER BY abs(x.alarm_val::numeric) DESC, x."时间戳"
            ) AS rn
        FROM x
    )
    SELECT
        rk.period                   AS "时间段",
        rk."公司"                   AS "公司",
        rk."场站"                   AS "场站",
        rk."组串编号"               AS "组串编号",
        rk."逆变器ID"               AS "逆变器ID",
        rk."支路编号"               AS "支路编号",
        rk."支路电流"               AS "支路电流",
        rk."组串平均电流"           AS "组串平均电流",
        rk."单支路当前偏差率(%)"    AS "单支路当前偏差率(%)",
        rk."整体偏差率(%)"          AS "整体偏差率(%)",
        rk."偏差率变化速率(%/h)"    AS "偏差率变化速率(%/h)",
        rk."20分钟相对极差(%)"      AS "20分钟相对极差(%)",
        rk.alarm_tag                AS "报警类型",
        rk.alarm_val                AS "报警最大值",
        rk.alarm_cnt                AS "报警次数"
    FROM rk
    WHERE rk.rn = 1
    ORDER BY
        CASE rk.period
            WHEN '{day} 10-11' THEN 1
            WHEN '{day} 12-13' THEN 2
            WHEN '{day} 14-15' THEN 3
            WHEN '{day} 15-16' THEN 4
        END,
        rk."公司",
        rk."场站",
        rk."组串编号",
        rk."逆变器ID",
        substring(rk."支路编号" FROM 'STRING_BRANCH([0-9]+)_A')::int,
        CASE rk.alarm_tag
            WHEN '①绝对值报警' THEN 1
            WHEN '②死值校验'   THEN 2
            WHEN '③突变报警'   THEN 3
            WHEN '④超限异常'   THEN 4
            WHEN '⑤轻度异常'   THEN 5
        END
    """


def export_query_c_csv(cur, day, path):
    """按查询C 导出 CSV（UTF-8 BOM），返回数据行数。"""
    # 同查询B：禁用 NestLoop，避免 base⟕hr⟕blkdev 的 O(N×M) 重算计划（见上）
    cur.execute('SET enable_nestloop = off')
    with open(path, 'wb') as f:
        f.write(codecs.BOM_UTF8)
        cur.copy_expert(
            'COPY (' + build_query_c_sql(day) + ') '
            "TO STDOUT WITH (FORMAT csv, HEADER true)", f)
    cur.execute('RESET enable_nestloop')
    with open(path, 'rb') as f:
        return sum(1 for _ in f) - 1


def main():
    ap = argparse.ArgumentParser(description='按日期生成 5 分钟汇总，或按查询A/B 导出 CSV')
    ap.add_argument('day', help='日期，例如 2026-11-12')
    ap.add_argument('--export-csv', nargs='?', const='', default=None,
                    help='按 pv_string_branch.sql §3 查询A 导出支路明细 CSV（可指定路径），'
                         '默认 pv_queryA_<日期>.csv；导出后直接退出，不改库')
    ap.add_argument('--export-b-csv', nargs='?', const='', default=None,
                    help='按查询B 导出 4 个 1 小时窗口支路汇总 CSV（可指定路径），'
                         '默认 pv_queryB_<日期>.csv；导出后直接退出，不改库')
    ap.add_argument('--export-c-csv', nargs='?', const='', default=None,
                    help='按查询C 导出报警次数统计 CSV（可指定路径），'
                         '默认 pv_queryC_<日期>.csv；导出后直接退出，不改库')
    ap.add_argument('--start', default=None,
                    help='导出起始时间（左闭），如 10 或 10:30；默认沿用 4 个采集窗口')
    ap.add_argument('--end', default=None,
                    help='导出结束时间（右开），如 11 或 11:30；需与 --start 同时给')
    args = ap.parse_args()

    if sum(x is not None for x in (args.export_csv, args.export_b_csv,
                                   args.export_c_csv)) > 1:
        ap.error('--export-csv / --export-b-csv / --export-c-csv 不能同时使用')
    if (args.export_csv is None and args.export_b_csv is None
            and args.export_c_csv is None and (args.start or args.end)):
        ap.error('--start/--end 只能与 --export-csv 一起使用')

    start = end = None
    if args.start or args.end:
        if not (args.start and args.end):
            ap.error('--start 和 --end 必须同时指定')
        try:
            start, end = parse_hms(args.start), parse_hms(args.end)
        except ValueError as e:
            ap.error(str(e))
        if start >= end:
            ap.error(f'--start 必须早于 --end（{start} >= {end}）')

    day = datetime.strptime(args.day, '%Y-%m-%d').strftime('%Y-%m-%d')

    conn = psycopg2.connect(load_pg_conn(), connect_timeout=10)
    conn.set_client_encoding('UTF8')
    cur = conn.cursor()
    cur.execute('SET statement_timeout = 0')

    t_all = time.time()
    try:
        if args.export_c_csv is not None:
            default_name = f'光伏偏差率统计_{day.replace("-", "")}.csv'
            out = os.path.abspath(args.export_c_csv or os.path.join(BASE_DIR, default_name))
            print(f'导出查询C 报警次数统计 {day} [4个1小时窗口] -> {out}', flush=True)
            n = export_query_c_csv(cur, day, out)
            conn.rollback()
            print(f'已导出 {n} 行，用时 {time.time() - t_all:.1f}s', flush=True)
            return

        if args.export_b_csv is not None:
            default_name = f'pv_queryB_{day.replace("-", "")}.csv'
            out = os.path.abspath(args.export_b_csv or os.path.join(BASE_DIR, default_name))
            print(f'导出查询B 汇总 {day} [4个1小时窗口] -> {out}', flush=True)
            n = export_query_b_csv(cur, day, out)
            conn.rollback()
            print(f'已导出 {n} 行，用时 {time.time() - t_all:.1f}s', flush=True)
            return

        if args.export_csv is not None:
            default_name = f'pv_queryA_{day.replace("-", "")}.csv'
            if start:
                default_name = (f'pv_queryA_{day.replace("-", "")}'
                                f'_{start[:5].replace(":", "")}-{end[:5].replace(":", "")}.csv')
            out = os.path.abspath(args.export_csv or os.path.join(BASE_DIR, default_name))
            span = f'{start}~{end}' if start else '4个采集窗口'
            print(f'导出查询A 明细 {day} [{span}] -> {out}', flush=True)
            n = export_query_a_csv(cur, day, out, start, end)
            conn.rollback()
            print(f'已导出 {n} 行，用时 {time.time() - t_all:.1f}s', flush=True)
            return

        t0 = time.time()
        part = ensure_partition(cur, day)
        print(f'[1/3] 分区: {part}', flush=True)
        n = refresh_5min(cur, day)
        conn.commit()
        print(f'[2/3] 5分钟汇总 UPSERT {n} 行，用时 {time.time() - t0:.1f}s', flush=True)

        t0 = time.time()
        cur.execute('ANALYZE pv_string_branch_5min')
        conn.commit()
        print(f'[3/3] ANALYZE 完成，用时 {time.time() - t0:.1f}s', flush=True)
        print(f'完成，总用时 {time.time() - t_all:.1f}s', flush=True)
    except Exception as e:
        conn.rollback()
        print(f'失败已回滚：{type(e).__name__}: {e}', flush=True)
        raise
    finally:
        cur.close()
        conn.close()


if __name__ == '__main__':
    main()
