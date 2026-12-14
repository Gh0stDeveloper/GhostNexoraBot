#!/usr/bin/env bash
set -Eeuo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/ghost-nexora-bot}"
SERVICE_USER="${SERVICE_USER:-ghostbot}"
SERVICE_GROUP="${SERVICE_GROUP:-${SERVICE_USER}}"

if [[ ! -d "${INSTALL_DIR}" ]]; then
  printf '[perms] instalación inexistente: %s\n' "${INSTALL_DIR}" >&2
  exit 1
fi

if ! id "${SERVICE_USER}" >/dev/null 2>&1; then
  printf '[perms] usuario de servicio inexistente: %s\n' "${SERVICE_USER}" >&2
  exit 1
fi

if ! getent group "${SERVICE_GROUP}" >/dev/null 2>&1; then
  printf '[perms] grupo de servicio inexistente: %s\n' "${SERVICE_GROUP}" >&2
  exit 1
fi

# El servicio solo necesita atravesar el checkout y leer artefactos de runtime.
# No se concede escritura sobre el código fuente ni sobre .git.
for dir in \
  "${INSTALL_DIR}" \
  "${INSTALL_DIR}/apps" \
  "${INSTALL_DIR}/apps/bot" \
  "${INSTALL_DIR}/apps/web"
do
  [[ -d "${dir}" ]] || continue
  chgrp "${SERVICE_GROUP}" "${dir}"
  chmod g+rx "${dir}"
done

make_service_readable() {
  local path="$1"
  [[ -e "${path}" ]] || return 0
  chgrp -R "${SERVICE_GROUP}" "${path}"
  # g+rX agrega lectura y traversal sin convertir archivos normales en ejecutables.
  chmod -R g+rX "${path}"
}

# Artefactos compilados y recursos que Node/Next/Whisper consumen en runtime.
make_service_readable "${INSTALL_DIR}/apps/bot/dist"
make_service_readable "${INSTALL_DIR}/apps/bot/assets"
make_service_readable "${INSTALL_DIR}/apps/web/.next"
make_service_readable "${INSTALL_DIR}/node_modules"
make_service_readable "${INSTALL_DIR}/apps/bot/node_modules"
make_service_readable "${INSTALL_DIR}/apps/web/node_modules"
make_service_readable "${INSTALL_DIR}/venv-whisper"

# Todo el código del checkout debe ser legible por el grupo del servicio:
# npm lee los package.json de cada workspace y el bot puede ejecutar fuente
# TypeScript. Un checkout creado por root con UMask=0077 queda 0600 y el
# servicio entra en bucle de reinicio (EACCES en apps/web/package.json).
# Se excluyen .git, node_modules (arriba) y secretos por nombre.
find "${INSTALL_DIR}" \
  -path "${INSTALL_DIR}/.git" -prune -o \
  -name node_modules -prune -o \
  \( -name '.env' -o -name '.env.*' -o -name '*.pem' -o -name '*.key' \
     -o -name '*.p12' -o -name 'credentials*' -o -name '*secret*' \
     -o -name 'id_rsa*' -o -name '.npmrc' \) -prune -o \
  -exec chgrp "${SERVICE_GROUP}" {} + \
  -exec chmod g+rX {} + 2>/dev/null || true

# Next puede escribir caché en producción; el resto del checkout permanece de solo lectura.
if [[ -d "${INSTALL_DIR}/apps/web/.next/cache" ]]; then
  if [[ "${EUID}" -eq 0 ]]; then
    chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "${INSTALL_DIR}/apps/web/.next/cache"
  else
    chgrp -R "${SERVICE_GROUP}" "${INSTALL_DIR}/apps/web/.next/cache"
  fi
  chmod -R u+rwX,g+rX "${INSTALL_DIR}/apps/web/.next/cache"
fi

# El secreto de configuración conserva el modelo root + grupo del servicio.
if [[ -f "${INSTALL_DIR}/.env" ]]; then
  if [[ "${EUID}" -eq 0 ]]; then
    chown root:"${SERVICE_GROUP}" "${INSTALL_DIR}/.env"
  else
    chgrp "${SERVICE_GROUP}" "${INSTALL_DIR}/.env"
  fi
  chmod 0640 "${INSTALL_DIR}/.env"
fi

# Verificación real: si el usuario del servicio no puede leer los
# package.json que npm necesita, fallar aquí (antes de reiniciar) en vez
# de dejar el bot en bucle de reinicio.
if [[ "${EUID}" -eq 0 && "${SERVICE_USER}" != "root" ]] && command -v runuser >/dev/null 2>&1; then
  for manifest in \
    "${INSTALL_DIR}/package.json" \
    "${INSTALL_DIR}/apps/bot/package.json" \
    "${INSTALL_DIR}/apps/web/package.json"
  do
    [[ -f "${manifest}" ]] || continue
    if ! runuser -u "${SERVICE_USER}" -- test -r "${manifest}"; then
      printf '[perms] %s no puede leer %s\n' "${SERVICE_USER}" "${manifest}" >&2
      exit 1
    fi
  done
fi

printf '[perms] runtime legible por %s:%s\n' "${SERVICE_USER}" "${SERVICE_GROUP}"
