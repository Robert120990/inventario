import React, { useState, useEffect } from 'react';
import { useInventory } from '../../context/InventoryContext';
import { Save, X, Eye, EyeOff, Mail } from 'lucide-react';
import { toast } from 'react-hot-toast';

const EMAIL_VALIDATION_RE = /^[^\s@<>(),;:"'[\]\\]+@[^\s@<>(),;:"'[\]\\]+\.[^\s@<>(),;:"'[\]\\]{2,}$/;

const isAdministratorRole = (roleObj) =>
  String(roleObj?.name || '').trim().toLowerCase() === 'administrador';

const UserForm = ({ onCancel, initialData }) => {
  const { addUser, updateUser, users, roles, isAdmin } = useInventory();
  const [error, setError] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const getDefaultNonAdminRole = (rolesList) =>
    (rolesList || []).find((r) => !isAdministratorRole(r));

  const [formData, setFormData] = useState(() => {
    if (initialData) {
      const matchedRole = (roles || []).find(
        (r) =>
          (initialData.role_id && String(r.id) === String(initialData.role_id)) ||
          String(r.name || '').toLowerCase() === String(initialData.roleName || initialData.role || '').toLowerCase()
      );
      const fallbackRole = matchedRole || getDefaultNonAdminRole(roles);
      const resolvedRoleId = initialData.role_id || fallbackRole?.id || '';
      const resolvedIsAdmin = matchedRole
        ? isAdministratorRole(matchedRole)
        : String(initialData.role || '').toLowerCase() === 'admin';
      return {
        username: initialData.username || '',
        email: initialData.email || '',
        password: '',
        role_id: resolvedRoleId,
        role: resolvedIsAdmin ? 'admin' : 'user',
        isActive: initialData.isActive !== false
      };
    }
    const defaultRole = getDefaultNonAdminRole(roles);
    return {
      username: '',
      email: '',
      password: '',
      role_id: defaultRole?.id || '',
      role: 'user',
      isActive: true
    };
  });

  useEffect(() => {
    if (!initialData && !formData.role_id && Array.isArray(roles) && roles.length > 0) {
      const defaultRole = getDefaultNonAdminRole(roles);
      if (defaultRole) {
        setFormData((prev) => ({
          ...prev,
          role_id: defaultRole.id,
          role: 'user'
        }));
      }
    }
  }, [initialData, formData.role_id, roles]);

  const handleChange = (e) => {
    const { name, value } = e.target;
    if (name === 'role_id') {
      if (!isAdmin) return;
      const selectedRole = roles.find(r => String(r.id) === String(value));
      const isAdm = isAdministratorRole(selectedRole);
      setFormData(prev => ({
        ...prev,
        role_id: value === '' ? '' : Number(value),
        role: isAdm ? 'admin' : 'user'
      }));
    } else {
      setFormData(prev => ({ ...prev, [name]: value }));
    }
    if (error) setError('');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const cleanUsername = formData.username.trim();
    const cleanEmail = (formData.email || '').trim().toLowerCase();

    if (!cleanUsername) {
      setError('El nombre de usuario es obligatorio.');
      return;
    }

    if (cleanEmail && !EMAIL_VALIDATION_RE.test(cleanEmail)) {
      setError('Ingresa un correo electrónico válido para asignar al usuario.');
      return;
    }

    if (!initialData && !formData.password.trim()) {
      setError('La contraseña es obligatoria para nuevos usuarios.');
      return;
    }

    if (!initialData && users.some(u => u.username.toLowerCase() === cleanUsername.toLowerCase())) {
      setError('Este nombre de usuario ya existe.');
      return;
    }

    if (initialData && users.some(u => u.username.toLowerCase() === cleanUsername.toLowerCase() && u.id !== initialData.id)) {
      setError('Este nombre de usuario ya está ocupado por otra cuenta.');
      return;
    }

    if (cleanEmail) {
      const emailTaken = users.find(
        (u) => String(u.email || '').trim().toLowerCase() === cleanEmail && (!initialData || u.id !== initialData.id)
      );
      if (emailTaken) {
        setError(`El correo "${cleanEmail}" ya está asignado al usuario "${emailTaken.username}".`);
        return;
      }
    }

    if (!formData.role_id) {
      setError('Debes seleccionar un rol para el usuario.');
      return;
    }

    const selectedRoleObj = roles.find((r) => String(r.id) === String(formData.role_id));
    const syncedRole = isAdmin && isAdministratorRole(selectedRoleObj) ? 'admin' : 'user';
    const safeRoleId = isAdmin
      ? Number(formData.role_id)
      : Number(initialData?.role_id || getDefaultNonAdminRole(roles)?.id || formData.role_id);

    if (initialData) {
      const payload = {
        username: cleanUsername,
        email: cleanEmail || null,
        role: isAdmin ? syncedRole : (initialData.role || 'user'),
        role_id: safeRoleId,
        isActive: formData.isActive
      };
      if (formData.password && formData.password.trim() !== '') {
        payload.password = formData.password.trim();
      }
      const res = await updateUser(initialData.id, payload);
      if (res.success) {
        toast.success('Usuario actualizado exitosamente');
        onCancel();
      } else {
        setError(res.message || 'Error al actualizar usuario');
      }
    } else {
      const res = await addUser({
        username: cleanUsername,
        email: cleanEmail || null,
        password: formData.password.trim(),
        role: syncedRole,
        role_id: safeRoleId,
        isActive: true
      });
      if (res.success) {
        toast.success('Usuario creado exitosamente');
        onCancel();
      } else {
        setError(res.message || 'Error al crear usuario');
      }
    }
  };

  return (
    <div>
      <div className="topbar" style={{ marginBottom: '1.5rem', borderBottom: 'none' }}>
        <h2 style={{ fontSize: '1.25rem', color: 'var(--color-primary)' }}>
          {initialData ? 'Editar Usuario' : 'Nuevo Usuario'}
        </h2>
        <button type="button" className="btn btn-outline" onClick={onCancel} aria-label="Cerrar formulario de usuario" style={{ padding: '0.25rem' }}>
          <X size={18} />
        </button>
      </div>

      {error && (
        <div style={{ backgroundColor: 'var(--color-danger)', color: 'var(--color-on-danger, #ffffff)', padding: '0.75rem', borderRadius: 'var(--radius)', marginBottom: '1.5rem', fontSize: '0.875rem' }}>
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit}>
        <div className="form-group">
          <label className="form-label" htmlFor="user-form-username">Nombre de Usuario</label>
          <input 
            id="user-form-username"
            type="text" 
            name="username" 
            className="form-input" 
            value={formData.username} 
            onChange={handleChange} 
            placeholder="Ej. raul.sosa"
            required 
          />
        </div>
        <div className="form-group">
          <label className="form-label" htmlFor="user-form-email" style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
            <Mail size={14} style={{ color: 'var(--color-primary)' }} />
            Correo Electrónico Asignado
          </label>
          <input 
            id="user-form-email"
            type="email" 
            name="email" 
            className="form-input" 
            value={formData.email} 
            onChange={handleChange} 
            placeholder="usuario@empresa.com"
          />
          <p style={{ margin: '0.3rem 0 0', fontSize: '0.73rem', color: 'var(--color-text-light)' }}>
            Este correo queda asignado exclusivamente al usuario para iniciar sesión en el sistema y usar su buzón en Correo Corporativo.
          </p>
        </div>
        <div className="form-group">
          <label className="form-label">
            Contraseña {initialData && <span style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', fontWeight: 'normal' }}>(Dejar en blanco para mantener la actual)</span>}
          </label>
          <div style={{ position: 'relative' }}>
            <input 
              type={showPassword ? "text" : "password"} 
              name="password" 
              className="form-input" 
              value={formData.password} 
              onChange={handleChange} 
              placeholder={initialData ? "••••••••" : "Contraseña segura"}
              required={!initialData}
              style={{ paddingRight: '2.5rem' }}
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
              title={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
              style={{
                position: 'absolute',
                right: '0.75rem',
                top: '50%',
                transform: 'translateY(-50%)',
                background: 'none',
                border: 'none',
                color: 'var(--color-text-light)',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center'
              }}
            >
              {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
        </div>
        <div className="form-group">
          <label className="form-label" htmlFor="user-form-role">Rol del Sistema</label>
          <select id="user-form-role" name="role_id" className="form-select" value={formData.role_id} onChange={handleChange} disabled={!isAdmin} required>
            {!formData.role_id && <option value="">Selecciona un rol...</option>}
            {roles.map(r => (
              <option key={r.id} value={r.id}>
                {r.name} {r.description ? `(${r.description})` : ''}
              </option>
            ))}
          </select>
          {!isAdmin && (
            <p style={{ margin: '0.3rem 0 0', fontSize: '0.73rem', color: 'var(--color-text-light)' }}>
              Solo un Administrador puede cambiar el rol asignado o modificar permisos elevados.
            </p>
          )}
        </div>

        <div style={{ marginTop: '2rem', display: 'flex', justifyContent: 'flex-end', gap: '1rem' }}>
          <button type="button" className="btn btn-outline" onClick={onCancel}>Cancelar</button>
          <button type="submit" className="btn btn-primary"><Save size={18} /> {initialData ? 'Guardar Cambios' : 'Crear Usuario'}</button>
        </div>
      </form>
    </div>
  );
};

export default UserForm;
