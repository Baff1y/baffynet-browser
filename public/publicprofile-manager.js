// public/profile-manager.js
class ProfileManagerUI {
  constructor() {
    this.currentProfile = null;
    this.profiles = [];
    this.init();
  }

  async init() {
    // Получаем профили и текущий профиль
    this.profiles = await window.electronAPI.getProfiles();
    this.currentProfile = await window.electronAPI.getCurrentProfile();
    
    // Слушаем события
    window.electronAPI.onProfileSwitched((event, profile) => {
      this.currentProfile = profile;
      this.updateUI();
    });
    
    window.electronAPI.onProfilesUpdated((event, profiles) => {
      this.profiles = profiles;
      this.updateUI();
    });
    
    window.electronAPI.onOpenProfileManager((event) => {
      this.show();
    });
    
    this.createUI();
    this.updateUI();
    
    // Горячая клавиша Ctrl+Shift+P для открытия менеджера профилей
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.shiftKey && e.key === 'P') {
        e.preventDefault();
        this.toggle();
      }
    });
  }

  createUI() {
    // Создаём модальное окно профилей
    const modal = document.createElement('div');
    modal.id = 'profile-manager-modal';
    modal.className = 'modal hidden';
    modal.innerHTML = `
      <div class="modal-content" style="width: 500px; max-height: 600px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 15px;">
          <h2 style="margin: 0;">👤 Profile Manager</h2>
          <button onclick="profileManager.hide()" style="background: none; border: none; font-size: 20px; cursor: pointer; color: var(--text-color);">×</button>
        </div>
        
        <div id="profile-list" style="max-height: 350px; overflow-y: auto; margin-bottom: 15px;">
          <!-- Список профилей -->
        </div>
        
        <div style="display: flex; gap: 10px;">
          <button id="create-profile-btn" style="flex: 1;">+ New Profile</button>
          <button id="import-profile-btn" style="flex: 1;">📥 Import</button>
        </div>
        
        <div style="margin-top: 15px; padding-top: 15px; border-top: 1px solid var(--border-color);">
          <h3>Profile Data Preview</h3>
          <pre id="profile-data-preview" style="background: rgba(0,0,0,0.2); padding: 10px; border-radius: 4px; max-height: 150px; overflow-y: auto; font-size: 12px;"></pre>
        </div>
      </div>
    `;
    
    document.body.appendChild(modal);
    
    // Обработчики кнопок
    document.getElementById('create-profile-btn').addEventListener('click', () => this.createProfile());
    document.getElementById('import-profile-btn').addEventListener('click', () => this.importProfile());
  }

  updateUI() {
    const list = document.getElementById('profile-list');
    if (!list || !this.profiles) return;
    
    list.innerHTML = this.profiles.map(profile => `
      <div class="profile-item" style="
        padding: 12px;
        border: 1px solid ${profile.id === this.currentProfile?.id ? '#47a3ff' : 'var(--border-color)'};
        border-radius: 8px;
        margin-bottom: 8px;
        background: ${profile.id === this.currentProfile?.id ? 'rgba(71, 163, 255, 0.1)' : 'transparent'};
      ">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div style="flex: 1;">
            <div style="font-weight: bold; color: var(--text-color);">
              ${this.escapeHtml(profile.name)}
              ${profile.id === this.currentProfile?.id ? ' <span style="color: #47a3ff; font-size: 11px;">(active)</span>' : ''}
            </div>
            <div style="font-size: 11px; color: #888; margin-top: 4px;">
              Created: ${new Date(profile.createdAt).toLocaleDateString()}
            </div>
          </div>
          <div style="display: flex; gap: 5px;">
            ${profile.id !== this.currentProfile?.id ? `
              <button onclick="profileManager.switchToProfile('${profile.id}')" 
                style="padding: 4px 12px; background: #47a3ff; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px;">
                Switch
              </button>
            ` : ''}
            <button onclick="profileManager.renameProfile('${profile.id}')" 
              style="padding: 4px 8px; background: #666; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px;">
              ✏️
            </button>
            <button onclick="profileManager.exportProfile('${profile.id}')" 
              style="padding: 4px 8px; background: #666; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px;">
              📤
            </button>
            ${this.profiles.length > 1 ? `
              <button onclick="profileManager.deleteProfile('${profile.id}')" 
                style="padding: 4px 8px; background: #ff4444; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px;"
                ${profile.id === this.currentProfile?.id ? 'disabled' : ''}>
                🗑
              </button>
            ` : ''}
          </div>
        </div>
      </div>
    `).join('');
    
    // Обновляем превью данных
    this.updateDataPreview();
  }

  async updateDataPreview() {
    const preview = document.getElementById('profile-data-preview');
    if (!preview) return;
    
    try {
      const data = await window.electronAPI.getAllProfileData();
      preview.textContent = JSON.stringify(data, null, 2);
    } catch (err) {
      preview.textContent = 'Error loading data';
    }
  }

  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  async createProfile() {
    const name = prompt('Enter profile name:');
    if (!name) return;
    
    try {
      await window.electronAPI.createProfile(name);
    } catch (err) {
      alert('Error creating profile: ' + err.message);
    }
  }

  async switchToProfile(profileId) {
    try {
      await window.electronAPI.switchProfile(profileId);
      // Перезагружаем страницу для применения нового localStorage
      location.reload();
    } catch (err) {
      alert('Error switching profile: ' + err.message);
    }
  }

  async deleteProfile(profileId) {
    const profile = this.profiles.find(p => p.id === profileId);
    if (!profile) return;
    
    if (!confirm(`Are you sure you want to delete profile "${profile.name}"?`)) return;
    
    try {
      await window.electronAPI.deleteProfile(profileId);
    } catch (err) {
      alert('Error deleting profile: ' + err.message);
    }
  }

  async renameProfile(profileId) {
    const profile = this.profiles.find(p => p.id === profileId);
    if (!profile) return;
    
    const newName = prompt('Enter new name:', profile.name);
    if (!newName) return;
    
    try {
      await window.electronAPI.renameProfile(profileId, newName);
    } catch (err) {
      alert('Error renaming profile: ' + err.message);
    }
  }

  async exportProfile(profileId) {
    try {
      const data = await window.electronAPI.exportProfile(profileId);
      
      // Создаём blob и скачиваем
      const blob = new Blob([data], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `profile-${profileId}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert('Error exporting profile: ' + err.message);
    }
  }

  async importProfile() {
    try {
      const result = await window.electronAPI.importProfile();
      if (result) {
        alert('Profile imported successfully!');
      }
    } catch (err) {
      alert('Error importing profile: ' + err.message);
    }
  }

  show() {
    document.getElementById('profile-manager-modal').classList.remove('hidden');
  }

  hide() {
    document.getElementById('profile-manager-modal').classList.add('hidden');
  }

  toggle() {
    const modal = document.getElementById('profile-manager-modal');
    if (modal.classList.contains('hidden')) {
      this.show();
    } else {
      this.hide();
    }
  }
}

// Инициализация после загрузки DOM
let profileManager;
window.addEventListener('DOMContentLoaded', () => {
  profileManager = new ProfileManagerUI();
});