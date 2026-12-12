/**
 * 全量回归的**条目清单**（唯一出处）。
 *
 * 为什么单独一支文件，而不是继续从 `package.json` 的 `test:all` 里拆 `&&`：
 *   ① `test:all` 现在是"preflight → 建副本 → run-suite"三段，它自己就是被 run-suite 跑的那条链，
 *      再去拆它就是**自己解析自己**的死循环（上一版就是这么写的，`npm run test:all` 会递归到爆栈）；
 *   ② 链不该有一处"抄一份清单"：抄的那份必然过期，而过期后的表现是"没人跑得起来"，不是"跑出来是红的"。
 *      现在条目键（`test:xxx`）只在这里有一份，命令本体仍只在 `package.json` 一份，两者不重复。
 *
 * 顺序的原则：先静（lint / arch / sql，秒级、且不依赖实例）、再流程与专项（smoke/flow/panel…）、
 * 最后是需要长实例与重 IO 的（perf 压测放最末，红了不影响前面的结论）。
 *
 * 新增一套：在 `package.json` 里加 `test:<名字>` 的 command，再把键加进本数组——两处各一处，不重复描述。
 */
export const SUITE_ITEMS = [
  /* 静态与结构（不起实例也能判，先跑省时间） */
  'test:lint', 'test:arch', 'test:sql', 'test:busy', 'test:unzip',
  /* 主流程与契约 */
  'test:smoke', 'test:contract', 'test:flow', 'test:basic', 'test:readiness',
  /* 导入族（表 / 材料包 / 建组评委派发 / 分批 / 阶段分流） */
  'test:package', 'test:panel', 'test:groupname', 'test:stage', 'test:large', 'test:exports',
  /* 分组、分配与评审动作 */
  'test:gate', 'test:groupwin', 'test:withdraw', 'test:grouporder', 'test:batchauto', 'test:scoring', 'test:gap', 'test:preview',
  /* 材料入库那一步的字节处理（线性化）：紧跟 preview 一族，因为三者读的是同一批落库路径 */
  'test:linearize',
  /* 账号、口令与通知 */
  'test:captcha', 'test:password', 'test:reminder', 'test:misc',
  /* 界面与工程边界 */
  'test:adminux', 'test:robust', 'test:staleness',
  /* 备份与并发、外部报告复核 */
  'test:backup', 'test:concurrent', 'test:cross',
  /* 压测放最末：它最慢，且红了不该影响前面任何一条的结论 */
  'test:perf',
];
