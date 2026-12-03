/**
 * 写剪贴板的统一入口。
 *
 * 为什么需要回退：`navigator.clipboard` 只在**安全上下文**（https 或 localhost）可用。
 * 本项目是以 http 访问本机服务的，用机器名或局域网 IP 访问时（如 `http://192.168.1.5:22222`），
 * 该 API 直接是 undefined 或 reject —— 而「复制」恰恰是这类场景下最常用的动作。
 * 此时退回 `document.execCommand('copy')`，它没有安全上下文限制。
 *
 * 返回是否成功，由调用方决定提示语气（成功 toast / 手动复制的指引）。
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard !== undefined && navigator.clipboard.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 落到下面的回退：权限被拒或非安全上下文，都还有救
    }
  }
  return legacyCopy(text)
}

/**
 * execCommand 回退。
 *
 * textarea 必须真的在 DOM 里且可选中，故用 fixed + 透明定位而不是 display:none
 * —— 后者选不中内容，execCommand 会静默失败。
 */
function legacyCopy(text: string): boolean {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '0'
  area.style.left = '0'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.body.removeChild(area)
  }
}
