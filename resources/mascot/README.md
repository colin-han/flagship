# 海獭船长（Flagship 形象）

`captain-otter-sprite.png` / `.svg` 是 8 个姿势的雪碧图：2048×1024，4 列 2 行，每格 512×512，透明背景。

| 列 1 | 列 2 | 列 3 | 列 4 |
|---|---|---|---|
| 上排 `idle` 待命 | `lookout` 瞭望 | `wave` 挥手 | `point` 指向 |
| 下排 `think` 思考 | `celebrate` 庆祝 | `alert` 提醒 | `sleep` 休眠 |

界面里按姿势名取格子：`src/renderer/mascotLogic.ts` 的 `mascotCell` 给出列与行，`Mascot` 组件用 CSS 背景定位取图。

`lookout.png` 是单个瞭望姿势（512×512），给 README 使用。

## 重新生成

`gen.py` 用 Python 标准库生成 SVG，再用 `rsvg-convert`（librsvg）转成 PNG。在本目录运行：

```
python3 gen.py
```

会在当前目录写出 `captain-otter-sprite.svg`、`preview.svg`、8 个单格 `<姿势>.svg` 与对应的 `.png`。改姿势时改 `gen.py` 里的 `P_` 字典与 `order` 列表，并保持 `mascotLogic.ts` 的格子顺序一致。
