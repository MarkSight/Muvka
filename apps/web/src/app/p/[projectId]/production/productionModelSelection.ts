/**
 * 制作页页头模型选择器的页签映射。
 *
 * 数据通道：`ProductionPageBody` 在集数 / 制作模式行渲染唯一的模型选择器，本模块只把当前页签
 * 映射成应该显示的模型类别，不读写模型状态、localStorage 或网络。
 *
 * 边界：资产清单、拍摄计划、分镜表都显示图像模型；视频轨显示视频模型；广告项目的渠道变体与
 * 交付页没有本选择器。未知页签返回 null，避免未来新增页签误显示一个与当前工作无关的控件。
 */

type ProductionModelKind = "image" | "video";

/** 当前制作页签对应的模型类别；null 表示页头不显示模型选择器。 */
export function productionModelKindForTab(tab: string): ProductionModelKind | null {
  switch (tab) {
    case "asset_list":
    case "shooting_plan":
    case "material_images":
    case "storyboard_table":
      return "image";
    case "video_tracks":
      return "video";
    default:
      return null;
  }
}
