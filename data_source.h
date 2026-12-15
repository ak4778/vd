#pragma once

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

struct ds_node {
  char id[64];
  char name[128];
  char channelCode[128];
  char isOnline[16];
  char cameraType[16];
  char operation[64];
  char customOperation[256];
  char P1[128];
  char P3[128];
  char P4[128];
  // 标志位：字段是否在更新请求中提供（用于动态拼接 SET 子句，避免覆盖未提供的字段）
  int has_operation;
  int has_customOperation;
};

struct ds_query {
  const char *isOnline;
  const char *cameraType;
  const char *operation;
  const char *keyword;
  int page;
  int pageSize;
  // 标志位：参数是否出现在 URL 中（区分空值和未设置）
  int has_isOnline;
  int has_cameraType;
  int has_operation;
};

struct ds_result {
  struct ds_node *nodes;
  int count;
  int total;
};

// 告警事件流水行（对应 PG 表 wind_alarm，由 wind_alarm.py 写入维护）
struct ds_alarm {
  unsigned long long id;   // 事件流水号（bigserial 主键，增量游标）
  char event[16];          // ALARM / RECOVER
  char ts[24];             // 触发数据点时刻（可为空串）
  char region_company_name[128];
  char station_name[128];
  char device_id[64];
  char device_name[128];
  char point_code[64];
  char point_name[128];
  char rule_code[32];      // C01_HIGH / C02_FROZEN / ...
  char alarm_type[32];
  double temperature;
  double temp_rate;
  double range_1h;
  double range_20s;
  double alarm_value;
  char detail[1024];
};

struct ds_driver {
  const char *name;
  int (*init)(const char *path);
  void (*cleanup)(void);
  int (*is_available)(void);
  int (*get_nodes)(struct ds_query *query, struct ds_result *result);
  int (*update_nodes)(struct ds_node *nodes, int count);
};

int ds_init(const char *path);
void ds_cleanup(void);

int ds_get_nodes(struct ds_query *query, struct ds_result *result);
int ds_update_nodes(struct ds_node *nodes, int count);

// Check if data source is available (file exists for CSV, database open for SQLite)
int ds_is_available(void);

// ---- 告警事件流水查询（仅 PG 模式实现；SQLite/CSV 模式不支持） ----
// 1: 支持告警查询（PG 连接就绪且 wind_alarm 表存在）；0: 不支持（结果缓存）
int ds_alarm_supported(void);
// 拉取 id > after_id 的新告警事件（按 id 升序，最多 max_rows 行，主键索引扫描）。
// 返回实际行数（0 = 无新数据；-1 = 不支持或查询失败）
int ds_get_new_alarms(unsigned long long after_id, struct ds_alarm *rows,
                      int max_rows);
// 按 id 倒序分页查询告警历史（页码从 1 开始），total_out 返回匹配总数。
// point_code / rule_code / event 为可选精确过滤（NULL 或空串 = 不过滤）；
// alarm_type 为可选多值过滤（逗号分隔，如 "01-绝对值报警,02-死值校验"）；
// keyword 为可选模糊搜索（匹配 场站/设备名称/设备ID）；
// date 为可选单日过滤（'YYYY-MM-DD'，按本地时间的 ts 日期）。
// 返回实际行数（0 = 空页；-1 = 不支持或查询失败）
int ds_get_alarms_page(int page, int page_size, unsigned long long *total_out,
                       struct ds_alarm *rows, int max_rows,
                       const char *point_code, const char *rule_code,
                       const char *event, const char *alarm_type,
                       const char *keyword, const char *date);
// 启动预热：取最近 max_rows 行（旧 -> 新），用于初始化快照缓存与增量游标。
// 返回实际行数（0 = 空表；-1 = 不支持或查询失败）
int ds_get_recent_alarms(struct ds_alarm *rows, int max_rows);
// 按时间区间导出告警（start/end 为 'YYYY-MM-DD HH:MM:SS'，闭区间，
// 按 ts 升序，最多 max_rows 行）。
// 返回实际行数（0 = 区间内无数据；-1 = 不支持或查询失败）
int ds_get_alarms_range(const char *start, const char *end,
                        struct ds_alarm *rows, int max_rows);

// ---- 光伏电流异常查询（仅 PG 模式实现；SQLite/CSV 模式不支持） ----
// 行结构对应 PG 表 pv_circuit_ab（由 pv_to_excel.py 写入维护）
struct ds_pv_circuit_ab {
  char abnormal_date[16];
  char region_company_name[128];
  char station_name[128];
  char site_id[64];
  char device_id[64];
  char inverter_name[128];
  char ts[24];
  char time_window[32];
  int  total_branch_cnt;
  int  neg_branch_cnt;
  int  zero_branch_cnt;
  int  fluct_branch_cnt;
  int  total_neg_seconds;
  int  total_zero_seconds;
};

// ds_get_pv_circuit_ab_page: 按 abnormal_date + ts 倒序分页查询。
// date / region / station_name / device_id 为可选精确过滤（NULL/空 = 不限）。
// keyword 为可选模糊搜索（场站 / 逆变器名 / 逆变器ID）。
// 返回实际行数（0 = 空页；-1 = 不支持或查询失败）。
int ds_get_pv_circuit_ab_page(int page, int page_size,
                              unsigned long long *total_out,
                              struct ds_pv_circuit_ab *rows, int max_rows,
                              const char *date,
                              const char *region,
                              const char *station_name,
                              const char *device_id,
                              const char *keyword);

#ifdef __cplusplus
}
#endif
