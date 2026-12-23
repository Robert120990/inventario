// Master list of all screens and modules in the system with granular RBAC actions
export const SYSTEM_MODULES = [
  // 1. Operaciones
  {
    id: 'dashboard',
    name: 'Dashboard Principal',
    group: 'Operaciones',
    desc: 'Métricas, KPIs y accesos rápidos',
    actions: ['view']
  },
  {
    id: 'products',
    name: 'Catálogo de Productos',
    group: 'Operaciones',
    desc: 'Existencias, precios, categorías y SKU',
    actions: ['view', 'create', 'edit', 'delete', 'export']
  },
  {
    id: 'inventory-count',
    name: 'Toma de Inventario',
    group: 'Operaciones',
    desc: 'Conteo físico y ajustes transaccionales',
    actions: ['view', 'create', 'edit', 'delete', 'export']
  },
  {
    id: 'movements',
    name: 'Movimientos de Almacén',
    group: 'Operaciones',
    desc: 'Entradas, salidas, transporte y remisiones',
    actions: ['view', 'create', 'edit', 'delete', 'export']
  },
  {
    id: 'email',
    name: 'Correo Corporativo (IMAP/SMTP)',
    group: 'Operaciones',
    desc: 'Configuración IMAP/SMTP, bandeja de correo y envío de cortes y movimientos',
    actions: ['view', 'create', 'edit', 'delete']
  },

  // 2. Reportes
  {
    id: 'insurance',
    name: 'Corte de Seguro',
    group: 'Reportes',
    desc: 'Reporte valorizado de póliza asegurada y congelamiento de cortes',
    actions: ['view', 'edit', 'delete', 'export']
  },
  {
    id: 'summary',
    name: 'Resumen Detallado',
    group: 'Reportes',
    desc: 'Kardex consolidado de existencias y flujo',
    actions: ['view', 'export']
  },
  {
    id: 'summary2',
    name: 'Resumen Diario',
    group: 'Reportes',
    desc: 'Volumen diario, liquidación de cortes y facturación SIPE',
    actions: ['view', 'edit', 'delete', 'export']
  },

  // 3. Seguridad
  {
    id: 'security-users',
    name: 'Usuarios del Sistema',
    group: 'Seguridad',
    desc: 'Crear, editar, desactivar y resetear usuarios',
    actions: ['view', 'create', 'edit', 'delete', 'export']
  },
  {
    id: 'security-access',
    name: 'Accesos y Permisos',
    group: 'Seguridad',
    desc: 'Matriz granular de permisos por usuario',
    actions: ['view', 'edit']
  },
  {
    id: 'security-roles',
    name: 'Roles del Sistema',
    group: 'Seguridad',
    desc: 'Definición de roles y perfiles de acceso',
    actions: ['view', 'create', 'edit', 'delete']
  },
  {
    id: 'security-logs',
    name: 'Bitácora del Sistema',
    group: 'Seguridad',
    desc: 'Auditoría y registro de actividad en tiempo real',
    actions: ['view', 'export']
  },
  {
    id: 'security-sessions',
    name: 'Usuarios Conectados',
    group: 'Seguridad',
    desc: 'Monitor de sesiones activas y desconexión remota',
    actions: ['view', 'delete']
  },
  {
    id: 'security-changelog',
    name: 'Historial de Cambios',
    group: 'Seguridad',
    desc: 'Registro de versiones del sistema y mejoras',
    actions: ['view', 'create', 'delete']
  },
  {
    id: 'security-notifications',
    name: 'Bandeja de Notificaciones',
    group: 'Seguridad',
    desc: 'Alertas y notificaciones internas del sistema',
    actions: ['view', 'create', 'delete']
  },
  {
    id: 'security-manual',
    name: 'Manual de Usuario',
    group: 'Seguridad',
    desc: 'Guía operativa de uso y documentación',
    actions: ['view']
  },

  // 4. Configuración
  {
    id: 'settings',
    name: 'Configuración del Sistema',
    group: 'Configuración',
    desc: 'Personalización, temas, categorías y documentos',
    actions: ['view', 'edit']
  }
];

export const GROUPS_ORDER = ['Operaciones', 'Reportes', 'Seguridad', 'Configuración'];
