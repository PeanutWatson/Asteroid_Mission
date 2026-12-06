// 天问二号 · 2016 HO3 采样模拟器 —— 全部可调参数
// 调手感 / 调数值只改这一个文件。物理常数为真实任务量级，照抄自开发文档，不要随意放大。
// 单位：米 / 秒 / 千克 / 弧度（角度类参数以 Deg 结尾）。

export const CONFIG = {
  // ───────────────────────── 时间 ─────────────────────────
  time: {
    // 时间压缩倍率：仿真时间 = 真实时间 × 8。
    // 【时间压缩的陷阱，务必保留本段注释】
    // 如果只把「视觉自转」加速 8 倍而物理仍按真实角速度积分，探测器为了跟上看见的地面
    // 就得以 8ω 跟转，离心加速度按 (8ω)² = 64 倍放大，探测器会瞬间被甩飞。
    // 正确做法是「整体时间压缩」：物理层始终用真实常数（ω、μ 不变），只是把仿真时钟
    // 相对真实时钟拨快 8 倍。这样离心 / 引力之比不变，HUD 上的数值也仍是真实物理量。
    compression: 8,
    // 时间加速档位（真实时间 → 仿真时间的倍率）。运行时可在 ×1 … ×32 之间切换：
    // 顶栏「时间 ×N」/ 键盘 [ 与 ]。加速的是整个仿真时钟（物理、自转、推进剂一起变快），
    // 采样流程里的操作计时（3 s 接触窗口、20 s 悬停等）仍是真实秒，不会被压缩。
    speeds: [1, 2, 4, 8, 16, 32],   // 默认 8×（下标由 main.js 按 compression 定位）；慢档给贴近地表的手动精细操作留出反应时间
    physStep: 1 / 120,     // 物理固定步长（仿真秒），60Hz 累加器，渲染与物理解耦
    maxFrameDt: 0.1,       // 单帧最大真实时间（切到后台再回来时防止积分爆炸）
  },

  // ───────────────────────── 小行星 2016 HO3 ─────────────────────────
  asteroid: {
    mu: 9e-4,              // 引力参数 GM，m³/s²（质量约 1.4 万吨）。物理层只读这一项
    mass: 1.4e7,           // kg，约 1.4 万吨（= μ / G，与 μ 自洽）。仅作记录，代码不读取
    density: 1200,         // kg/m³（约 1.2 g/cm³，碎石堆）。仅作记录；模型体积约 8971 m³ → 约 1.08 万吨
    // 三轴尺寸（米）：X 长轴、Y 短轴（自转轴近似方向）、Z 中轴。
    // 形状取自用户提供的模型：长轴 35 m，其余两轴按模型比例（实测 35.0 × 28.7 × 27.9 m）。
    // 文档给的 35×20×18 与模型比例不符，以模型为准（见交付说明）。仅作记录：实际外形以 assets/asteroid.bin 为准，代码不读取本项。
    size: { x: 35, y: 28.7, z: 27.9 },
    asset: 'assets/asteroid.bin',   // 小行星模型资产：由离线脚本从 GLB 生成（抽稀三档 + 符号距离场 + 逐顶点遮蔽）
    spinPeriod: 1680,      // 自转周期，s（28 分钟）。ω = 2π / 1680 ≈ 3.74e-3 rad/s
    spinTiltDeg: 9,        // 自转轴相对本体短轴的倾角（带一点非主轴翻滚）
    spinPhaseDeg: 35,      // 初始自转相位
    attachRho: 4.0,        // 可附着区：距自转轴 ≤ 4 m（离心加速度 ω²ρ ≤ 5.6e-5 m/s²）
    albedo: 0.06,          // 反照率。仅作记录，代码不读取
    meshLevel: 7,          // 近距网格档位：7 → 33 万三角形，6 → 8.2 万，5 → 2 万（远距自动改用 2 万）。画质档位会覆盖本项
    rockCount: 2600,       // 表岩屑 InstancedMesh 实例数
  },

  // ───────────────────────── 探测器 ─────────────────────────
  probe: {
    mass: 2115,            // kg
    inertia: [7200, 3000, 7400],   // 主惯量 kg·m²（本体 X 俯仰 / Y 滚转 / Z 偏航），含两侧太阳翼
    headY: -1.45,          // 触碰采样头底面（激光测距零点）在本体坐标系的位置
    wingSpan: 15.0,
    wingRadius: 2.35,      // 单片圆形太阳翼半径（直径 4.7 m）
    dishDiameter: 1.5,
    capsuleDiameter: 0.75,
  },

  // ───────────────────────── 推进 ─────────────────────────
  propulsion: {
    rcsForce: 8,           // N，RCS 单轴平移总推力（a ≈ 3.8e-3 m/s²）
    rcsTorque: 20,         // N·m，RCS 单轴姿态力矩（α ≈ 2.8e-3 rad/s²）
    rcsIsp: 100,           // s
    mainThrust: 300,       // N，化学主发动机（尾部，沿本体 -Z 方向推进）
    mainIsp: 280,          // s
    mainThrottleStep: 0.1, // 油门调节步长
    mainThrottleDefault: 0.5,
    ionThrust: 0.2,        // N，离子电推进（持续微推，沿本体 -Z）
    ionIsp: 1500,          // s
    pressThrust: 20,       // N，附着采样「喷气下压」总推力（ref-04）
    anchorDrill: 5,        // N，附着采样「锚固钻压」（ref-04）
    propellant: { chemical: 36, ion: 3 },   // kg，化学推进剂 / 氙工质
    lowWarn: 0.2,          // 余量低于该比例告警
  },

  // ───────────────────────── 接触与损伤 ─────────────────────────
  contact: {
    bounceSpeed: 0.1,      // m/s，接触速度超过就弹开并造成姿态扰动
    damageSpeed: 0.3,      // m/s，超过判定「硬着陆损伤」，太阳翼可能折断
    restitution: 0.35,     // 软接触恢复系数
    restitutionBounce: 0.6,// 弹开时的恢复系数
    friction: 0.7,         // 与表岩屑的摩擦系数
    slop: 0.004,           // 允许的静穿透，m
  },

  // ───────────────────────── 采样流程 ─────────────────────────
  sampling: {
    hoverAlt: 30,          // m，采样点上空悬停高度
    hoverAltMin: 20,       // m，允许建立自转匹配的高度下限
    hoverAltMax: 40,       // m，上限
    lateralTol: 3.0,       // m，30 m 处水平偏差容限
    omegaErrPct: 0.5,      // %，相对角速度误差容限
    tiltTolDeg: 5,         // °，姿态（采样轴相对表面法向）容限
    relSpeedTol: 0.05,     // m/s，匹配阶段相对速度容限
    descentRateMax: 0.1,   // m/s，下降段下降率上限
    touchAlt: 1.0,         // m，采样高度
    touchAltTol: 0.15,     // m
    // 模式一 · 触碰：探测器悬停在 touch.hoverAlt，采样触手（桁架机械臂）自己慢慢伸下去触地，
    // 采样头在触手末端，内含一对反向旋转毛刷 + 四个高压气体喷口。
    touch: {
      window: 3.0, contactSpeedMax: 0.05, massMin: 20, massMax: 50, bounceDv: 0.06,
      hoverAlt: 4.0,        // m，触碰采样的悬停高度（触手从这里伸到地表，约 4 m）
      extendRate: 0.6,      // m/s，采样触手伸出速度上限（真实秒）
      extendGain: 0.6,      // 1/s，离地表越近伸得越慢：v = extendGain × 间隙，接触速度自然落在 contactSpeedMax 以内
      extendMin: 0.02,      // m/s，贴近地表时的最小伸出速度（= 接触速度的主要来源，必须 < contactSpeedMax）
      maxReach: 5.2,        // m，触手从采样头零平面往下最多伸多长（地形有凹陷时兜底，超出就中止并提示换点）
      contactGap: 0.05,     // m，触地判据：末端离地表 ≤ 这个距离就算触地（探测器缓慢上漂时触手也追得上）
      retractRate: 1.2,     // m/s，采样结束后收回触手的速度（真实秒）
    },
    // 模式二 · 悬停
    hover: { hold: 20.0, posTol: 0.5, insertDepth: 0.05, massMin: 50, massMax: 100, armTime: 2.0 },
    // 模式三 · 附着（六步，ref-04）
    anchor: {
      contactSpeedMax: 0.05,   // 第 2 步：着陆缓冲接触速度上限
      pressMin: 3.0,           // s，第 3 步：喷气下压最短时间
      pressMax: 10.0,          // s，过长会把表层碎屑吹散
      settleTime: 1.0,         // s，第 2 步：接触后稳定时间
      points: 4,               // 第 5 步：多点采样点数
      pointTime: 2.5,          // s，每个采样点耗时
      massPerPoint: 28,        // g
      catapultDv: 0.15,        // m/s，第 6 步推力未归零时的「弹射」速度
    },
    goalMass: 100,         // g，任务目标样品量
    ascentAlt: 30,         // m，复飞判定高度
  },

  // ───────────────────────── 载荷 ─────────────────────────
  payload: {
    scanRange: 80,         // m，载荷可扫描距离
    scanFovDeg: 14,        // °，扫描视场半角
    scanTime: 1.6,         // s，扫描所需时间
  },

  // ───────────────────────── 关卡 ─────────────────────────
  mission: {
    startDist: 500,        // m，巡航起点距小行星中心
    startDir: [0.55, 0.80, -0.25],   // 起点方向（世界系）
    closingSpeed: 0.4,     // m/s，初始接近速度
    quickStartDist: 60,    // m，「直接从下降阶段开始」的距离
    cruiseDoneDist: 150,   // m，巡航阶段结束距离（距表面）
    escapeDist: 2500,      // m，飞离判定
    escapeWarnDist: 900,
    fuelOutGrace: 12,      // s，推进剂耗尽后仍在远离时的宽限时间
  },
  // ───────────────────────── 手动飞行辅助 ─────────────────────────
  // 「速度保持」（Y 键，默认关）：把相对自转参考系的平移速度压到玩家给的目标速度 —— 按住平移键 = 给一个目标速度，
  // 松手 = 目标 0，自动刹停。只改写平移推力指令，不碰姿态、不碰任何物理常数；关掉后与纯手动完全一致。
  assist: {
    vHoriz: 0.15,         // m/s，按住 A / D / W / S 时的目标水平速度
    vVert: 0.08,          // m/s，按住 R / F 时的目标升降速度（低于下降率上限 0.1 m/s）
    kv: 0.5,              // 1/s，速度误差 → 期望加速度的比例增益
    band: 1.5e-3,         // m/s，速度死区（小于它不喷气，避免抖动）
    minAlt: 0.8,          // m，低于这个高度辅助让位（着陆 / 接触阶段）
  },

  // ───────────────────────── 自动驾驶 ─────────────────────────
  // 自动驾驶只做一件事：往输入层写「虚拟按键」，走与手动完全相同的物理与判定。
  // 速度类参数单位 m/s（仿真秒），kp / 增益类单位 1/s（仿真秒）。
  autopilot: {
    kp: 0.12,             // 位置误差 → 期望速度的比例增益（近处指数收敛）
    brakeK: 0.6,          // 刹车曲线系数：v ≤ sqrt(2·brakeK·a_rcs·距离)，保证来得及刹停
    vFar: 0.6,            // m/s，绕飞 / 远距进场的速度上限
    vNear: 0.25,          // m/s，距目标 80 m 以内的进场速度上限
    vVert: 0.25,          // m/s，沿采样点法向的速度上限（进入 20–40 m 悬停带之前）
    vBand: 0.1,           // m/s，进入悬停带后的法向速度上限（= 下降率上限）
    vHoriz: 0.15,         // m/s，进入悬停带后的水平速度上限
    anchorRate: 0.02,     // m/s，附着采样「descend」阶段的下降率（接触速度上限 0.05）
    climbRate: 0.3,       // m/s，复飞拉起速度
    safeRMin: 50,         // m，绕飞安全球半径下限（距小行星表面至少 32 m；最大半径约 17.5 m）
    safeRMax: 70,         // m，绕飞安全球半径上限
    refFar: 200,          // m，高于它用惯性参考系（不付自转的向心加速度 ω²r）
    refNear: 120,         // m，低于它完全随自转参考系；两者之间平滑过渡
    orbitK: 0.5,          // 绕飞时允许吃掉 RCS 加速度预算的比例（剩下的留给径向控制与刹车）
    safePerp: 22,         // m，直线进场的航线到小行星中心的最小垂距，小于它就改走安全球
    coneDeg: 30,          // °，与目标的夹角小于它才允许直线进场
    band: 1.5e-3,         // m/s，速度死区（小于它不喷气，避免抖动）
    maxRetries: 3,        // 采样中止后的自动重试次数上限
    surveyAlt: 45,        // m，勘察阶段扫描采样点的悬停高度（扫描距离上限 80 m）
    surveyTimeout: 120,   // s，勘察阶段等待扫描完成的兜底时间（真实秒）
    stageTimeout: 240,    // s，某一步（下降 / 采样 / 复飞）卡住超过这个时间就断开交还给玩家（真实秒）
    pressWait: 3.5,       // s，附着采样喷气下压后等多久再按 E 启动锚固（要求 3–10 s）
    speedNear: 8,         // 自动驾驶贴近地表（悬停带及以下 / 采样 / 复飞）时的时间倍率上限
    speedMid: 16,         // 自动驾驶在 200 m 以内的时间倍率上限（姿态匹配回路的采样率要求）
  },

  // ───────────────────────── 相机 ─────────────────────────
  camera: {
    fovThird: 48, fovFirst: 78, fovNav: 22,
    chaseDist: 24,         // m，第三人称基准距离
    chaseDistSpeedGain: 7, // 速度每 0.1 m/s 拉远的距离
    chasePitchDeg: 24,     // 默认俯角
    blendTime: 0.4,        // s，视角切换过渡
    followRate: 7,         // 1/s，相机跟随阻尼
  },

  // ───────────────────────── 渲染 ─────────────────────────
  render: {
    exposure: 1.0,
    sunDir: [-0.50, 0.78, 0.38],   // 指向太阳的单位向量（世界系）
    sunIntensity: 6.0,
    sunColor: 0xfff3e2,           // 约 5800 K，极淡暖调
    ambient: 0.012,               // ≤ 0.015，仅够看见背光面轮廓
    shadowMapSize: 4096,
    // Bloom：只允许极轻微一档，仅作用于喷流与太阳直射高光
    bloom: { strength: 0.22, radius: 0.35, threshold: 2.2 },
    // 探测器材质用的中性「太阳侧散射」环境（只含太阳方向的白色辉光，无彩色，不照亮小行星）。
    // 金属度 0.95 的隔热膜在纯黑太空里若无任何可反射的环境会全黑，故只给探测器补这一项；
    // 设为 0 即为严格的「唯一光源」效果。
    envFill: 0.55,
    // cd，探测器自带工作灯。灯离地约 1 m 时照度 = cd / 距离²：40 cd 是太阳直射（6.0）的 6.7 倍，
    // 灯下会糊成一团没有纹理的白斑；12 cd 约为 2 倍太阳直射，背光面 4 m 高处仍能看清地面。
    workLight: 12,
    pixelRatioMax: 1.5,
    starCount: 2600,
  },

  // ───────────────────────── 地球 ─────────────────────────
  earth: {
    radiusKm: 6371,
    distKm: 1.0e7,          // 采样阶段地球到小行星的距离：约 1000 万公里（0.067 AU）
    phaseDeg: 35,           // 相对太阳的相位角：0 = 满相。35° 时地球近乎满相、够亮
    // 真实视直径 = 2·atan(6371 / 1e7) ≈ 0.073°，在 1080p、48° 视场下不到 2 像素 —— 物理上就是一颗星点。
    // 为了让它「有存在感」又不变成一个大球，画面上按这个下限放大绘制（约 13 像素）；设为 0 即严格按真实比例。
    minAngularDeg: 0.6,
  },

  // ───────────────────────── 结局演出 ─────────────────────────
  ending: {
    // 分离返回舱时地球的距离：2.3 万公里（真实任务数据：2027-11-29 舱器分离，器地距离 2.3 万公里，
    // 当天 17:15 返回舱着陆；主探测器随后在 1.7 万公里处拉起机动转向 311P）。
    // 这个距离上地球视直径约 31° —— 在 40° 视场里是一颗占了画面三分之一强的大圆盘，这就是真实的分离画面。
    sepEarthDistKm: 2.3e4,
    departDur: 8.6,         // s，「远离小行星」+「飞向地球」两段镜头的总时长
  },

  // ───────────────────────── 材质规格表（照抄自开发文档 §2.1） ─────────────────────────
  materials: {
    mli: { base: 0xC9A227, dark: 0xB8860B, light: 0xE0BE5A, metalness: 0.95, roughnessMin: 0.30, roughnessMax: 0.45 },
    solar: { base: 0x16233F, edge: 0x1B2F5A, metalness: 0.55, roughnessMin: 0.22, roughnessMax: 0.32, back: 0xD9DADC },
    metal: { base: 0xA8AEB5, metalness: 1.0, roughnessMin: 0.32, roughnessMax: 0.40 },
    dish: { base: 0xD8D8D2, metalness: 0.15, roughness: 0.55 },
    capsule: { side: 0xEDEDE8, sideMetalness: 0.1, sideRoughness: 0.55, base: 0x241C16, baseMetalness: 0.05, baseRoughness: 0.85 },
    radiator: { base: 0xF2F2F0, metalness: 0.0, roughness: 0.75 },
    // 小行星：按用户上传的导航相机图像改为中性略暖的灰（文档 §2.1 原为灰褐 #6B5F52 / #3A332C）；
    // 斑驳、亮小点、颗粒全部由代码生成（textures.js 的 makeAsteroidSurface），不用模型自带贴图。
    asteroid: { base: 0x706F6D, dark: 0x383735, metalness: 0.0, roughnessMin: 0.92, roughnessMax: 1.0 },
  },

  // ───────────────────────── 音频 ─────────────────────────
  audio: { master: 0.7, trueSilence: false, bgm: { src: 'assets/bgm.mp3', volume: 0.35 } },

  // ───────────────────────── 画质档位 ─────────────────────────
  quality: {
    high: { shadow: 4096, bloom: true, pixelRatio: 1.5, level: 7 },
    mid: { shadow: 2048, bloom: true, pixelRatio: 1.0, level: 6 },
    low: { shadow: 1024, bloom: false, pixelRatio: 0.8, level: 5 },
  },
};

// 由周期导出的自转角速度（rad/s）
export const OMEGA = (2 * Math.PI) / CONFIG.asteroid.spinPeriod;
export const G0 = 9.80665;
