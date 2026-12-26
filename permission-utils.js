const supportedPermissions = new Set(['geolocation', 'media'])
const supportedMediaTypes = new Set(['audio', 'video'])

function normalizePermissionOrigin(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch (error) {
    return null
  }
}

function permissionKey(origin, permission) {
  const normalizedOrigin = normalizePermissionOrigin(origin)
  if (!normalizedOrigin || !supportedPermissions.has(permission)) return null
  return JSON.stringify([normalizedOrigin, permission])
}

function createPermissionDecision(origin, permission, allow, devices = {}, requestedMediaTypes = []) {
  const normalizedOrigin = normalizePermissionOrigin(origin)
  if (!normalizedOrigin || !supportedPermissions.has(permission)) return null
  if (permission === 'geolocation') {
    return { origin: normalizedOrigin, permission, allow: !!allow }
  }

  if (!allow) return null
  if (!Array.isArray(requestedMediaTypes) || requestedMediaTypes.length === 0) return null
  const requested = new Set(requestedMediaTypes)
  if (Array.from(requested).some(type => !supportedMediaTypes.has(type))) return null

  const allowedMediaTypes = Array.from(requested).filter(type =>
    type === 'video' ? devices.allowCamera === true : devices.allowMicrophone === true
  )
  if (allowedMediaTypes.length === 0) return null

  return {
    origin: normalizedOrigin,
    permission,
    allow: true,
    allowedMediaTypes,
    devices: {
      cameraId: allowedMediaTypes.includes('video') && typeof devices.cameraId === 'string' ? devices.cameraId : '',
      microphoneId: allowedMediaTypes.includes('audio') && typeof devices.microphoneId === 'string' ? devices.microphoneId : ''
    }
  }
}

function getRememberedPermission(permissions, origin, permission, requestedMediaTypes = []) {
  const key = permissionKey(origin, permission)
  const rule = key && permissions.get(key)
  if (!rule || typeof rule.allow !== 'boolean') return null
  if (permission !== 'media') return rule

  if (!Array.isArray(requestedMediaTypes) || requestedMediaTypes.length === 0) return null
  const requested = new Set(requestedMediaTypes)
  if (Array.from(requested).some(type => !supportedMediaTypes.has(type))) return null
  if (!Array.from(requested).every(type => rule.allowedMediaTypes.includes(type))) return null
  return rule
}

function loadRememberedPermissions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Saved site permissions must be an object')
  }

  const permissions = new Map()
  for (const [storedKey, storedRule] of Object.entries(value)) {
    if (!storedRule || typeof storedRule.allow !== 'boolean') continue
    const key = permissionKey(storedRule.origin, storedRule.permission)
    if (!key || key !== storedKey) continue

    const normalizedRule = storedRule.permission === 'media'
      ? createPermissionDecision(
          storedRule.origin,
          storedRule.permission,
          storedRule.allow,
          {
            allowCamera: storedRule.allowedMediaTypes?.includes('video') === true,
            allowMicrophone: storedRule.allowedMediaTypes?.includes('audio') === true,
            cameraId: storedRule.devices?.cameraId,
            microphoneId: storedRule.devices?.microphoneId
          },
          Array.isArray(storedRule.allowedMediaTypes) ? storedRule.allowedMediaTypes : []
        )
      : createPermissionDecision(storedRule.origin, storedRule.permission, storedRule.allow)

    if (normalizedRule) permissions.set(key, normalizedRule)
  }
  return permissions
}

module.exports = {
  createPermissionDecision,
  getRememberedPermission,
  loadRememberedPermissions,
  normalizePermissionOrigin,
  permissionKey
}
