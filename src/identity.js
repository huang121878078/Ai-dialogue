/**
 * identity.js — 服务端身份边界
 *
 * local 实验模式允许客户端传 userId（对照实验用）；
 * redis 真实模式只接受网关/服务端注入的可信 Header。
 *
 * 生产部署要求：
 * - 网关剥离客户端自带的 AUTH_USER_HEADER，鉴权后重新写入；
 * - 配置 AUTH_SHARED_SECRET 时，请求还必须带 Authorization: Bearer <secret>；
 * - 仅靠 Header 没有网关保护时不构成真实身份认证。
 */

/**
 * @param {{ headers: object }} req
 * @param {unknown} clientUserId 请求体或 URL 中带来的 userId（真实模式忽略）
 * @param {{ allowClientUserId?: boolean }} options
 * @returns {string}
 */
export function resolveUserId(req, clientUserId, { allowClientUserId = false } = {}) {
  if (allowClientUserId) {
    return typeof clientUserId === 'string' && clientUserId.trim() ? clientUserId.trim() : 'default';
  }
  const headerName = (process.env.AUTH_USER_HEADER ?? 'x-authenticated-user-id').trim().toLowerCase();
  const secret = process.env.AUTH_SHARED_SECRET?.trim();
  if (secret) {
    const auth = String(req?.headers?.authorization ?? '');
    if (auth !== `Bearer ${secret}`) {
      const err = new Error('身份校验失败：缺少有效的服务端凭证');
      err.status = 401;
      throw err;
    }
  }
  const value = req?.headers?.[headerName];
  const userId = Array.isArray(value) ? value[0] : value;
  if (typeof userId !== 'string' || !userId.trim()) {
    const err = new Error(`身份校验失败：缺少可信 Header ${headerName}`);
    err.status = 401;
    throw err;
  }
  return userId.trim();
}
