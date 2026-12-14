<?php
/**
 * Walkie Talkie PWA - Main Application
 *
 * Copyright (C) 2025 Matthew Asham
 *
 * This program is dual-licensed:
 *
 * 1. GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)
 *    For open source use, you can redistribute it and/or modify it under
 *    the terms of the GNU Affero General Public License as published by
 *    the Free Software Foundation, either version 3 of the License, or
 *    (at your option) any later version.
 *
 * 2. Commercial License
 *    For commercial or proprietary use without AGPL-3.0 obligations,
 *    contact Matthew Asham at https://www.asham.ca/
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

// Prevent caching during development
header("Cache-Control: no-store, no-cache, must-revalidate, max-age=0");
header("Cache-Control: post-check=0, pre-check=0", false);
header("Pragma: no-cache");
?>
<!DOCTYPE html>
<html lang="pt-BR">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Walkie Talkie</title>
    <link rel="manifest" href="manifest.json">
    <link rel="stylesheet" href="assets/style.css?v=<?php echo time(); ?>">
    <meta name="theme-color" content="#111622">
    <link rel="icon" type="image/png" sizes="192x192" href="assets/icon-192.png">
    <link rel="apple-touch-icon" sizes="192x192" href="assets/icon-192.png">
</head>
<body>
<?php
// Include custom header template if it exists
if (file_exists(__DIR__ . '/../templates/header.php')) {
    include __DIR__ . '/../templates/header.php';
}
?>
    <div id="app">
        <!-- Container de notificações para mensagens de erro -->
        <div id="notification-container" class="notification-container"></div>

        <header class="header">
            <h1>📻 Walkie Talkie</h1>
            <div class="channel-info">
                <span>Canal: <strong id="channel-display">1</strong></span>
                <span id="participants-count">0 participantes</span>
            </div>
            <div id="auth-link" class="auth-link" style="display: none;">
                <a href="/login.html" class="auth-link-btn">🔐 Entrar / Cadastrar</a>
            </div>
        </header>

        <main class="main">
            <div class="channel-selector">
                <label for="channel-input">Canal</label>
                <input type="number" id="channel-input" min="1" max="999" value="1" class="channel-input">
                <button id="join-channel-btn" class="join-btn">Entrar</button>
            </div>

            <div class="status-panel">
                <div class="status-row">
                    <div id="connection-status" class="status disconnected">
                        <span class="status-dot"></span>
                        <span class="status-text">Desconectado</span>
                    </div>

                    <div id="ping-indicator" class="ping-indicator offline" title="Latência da conexão">
                        <div class="ping-bars">
                            <span class="bar bar-1"></span>
                            <span class="bar bar-2"></span>
                            <span class="bar bar-3"></span>
                        </div>
                        <span id="ping-value" class="ping-value">-- ms</span>
                    </div>
                </div>

                <div id="speaking-indicator" class="speaking-indicator">
                    <span class="speaking-text">Alguém está falando...</span>
                </div>
            </div>

            <div class="controls">
                <button id="ptt-button" class="ptt-button" disabled>
                    <span class="ptt-icon">🎙️</span>
                    <span class="ptt-text">Segure para Falar</span>
                </button>

                <div class="volume-control">
                    <label for="volume">Vol</label>
                    <input type="range" id="volume" min="0" max="100" value="50">
                </div>

                <div class="beep-control">
                    <label for="courtesy-beep" class="checkbox-label">
                        <input type="checkbox" id="courtesy-beep" checked>
                        <span class="checkmark"></span>
                        Bipe de Cortesia
                    </label>
                </div>
            </div>

            <div class="instructions">
                <p>Pressione e segure o botão do microfone para falar no canal selecionado</p>
                <p>Certifique-se de permitir o acesso ao microfone quando solicitado</p>
            </div>

            <div id="history-panel" class="history-panel">
                <div class="history-header">
                    <h3>Histórico de Mensagens</h3>
                    <div class="history-controls">
                        <button id="play-all-btn" class="play-all-btn">Ouvir Tudo</button>
                        <button id="history-toggle" class="history-toggle-btn">Ocultar Histórico</button>
                    </div>
                </div>
                <div id="history-list" class="history-list">
                    <div class="history-empty">Nenhuma mensagem ainda</div>
                </div>
            </div>
        </main>

        <footer class="footer">
            <p><a href="https://github.com/awehttam/walkie-talkie-html5" target="_blank" rel="noopener noreferrer">Walkie Talkie</a> por awehttam</p>
            <p class="footer-credits">Modificado por João Pedro Vasconcelos, Ladielma Teixeira e Thiago Sant’Anna</p>
        </footer>
    </div>

    <script src="assets/clock-sync.js"></script>
    <script src="assets/playout.js"></script>
    <script src="assets/walkie-talkie.js?v=<?php echo time(); ?>"></script>
    <script src="assets/metrics.js"></script>
    <script>
        let deferredPrompt;
        let installButton;

        // Registro do Service Worker com verificação de atualizações
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.register('sw.js')
                .then(registration => {
                    console.log('Service Worker registered:', registration);
                    registration.update();

                    registration.addEventListener('updatefound', () => {
                        const newWorker = registration.installing;
                        newWorker.addEventListener('statechange', () => {
                            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                                showUpdateNotification(registration);
                            }
                        });
                    });
                })
                .catch(error => {
                    console.error('Service Worker registration failed:', error);
                });

            navigator.serviceWorker.addEventListener('controllerchange', () => {
                console.log('Service Worker updated, reloading page');
                window.location.reload();
            });
        }

        function showUpdateNotification(registration) {
            const updateButton = document.createElement('button');
            updateButton.textContent = '🔄 Atualização Disponível';
            updateButton.className = 'update-btn';
            updateButton.style.cssText = `
                position: fixed;
                top: 12px;
                left: 12px;
                background: #10b981;
                color: #042f2e;
                font-weight: 700;
                border: none;
                padding: 8px 14px;
                border-radius: 8px;
                cursor: pointer;
                font-size: 13px;
                z-index: 1000;
                box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
            `;
            updateButton.addEventListener('click', () => {
                if (registration.waiting) {
                    registration.waiting.postMessage({ type: 'SKIP_WAITING' });
                    updateButton.remove();
                }
            });
            document.body.appendChild(updateButton);

            setTimeout(() => {
                if (document.body.contains(updateButton)) {
                    updateButton.remove();
                }
            }, 10000);
        }

        // Prompt de instalação PWA
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            deferredPrompt = e;
            showInstallButton();
        });

        function showInstallButton() {
            if (!installButton) {
                installButton = document.createElement('button');
                installButton.textContent = '📲 Instalar App';
                installButton.className = 'install-btn';
                installButton.style.cssText = `
                    position: fixed;
                    top: 12px;
                    right: 12px;
                    background: #192132;
                    color: #34d399;
                    border: 1px solid rgba(16, 185, 129, 0.4);
                    font-weight: 600;
                    padding: 8px 14px;
                    border-radius: 8px;
                    cursor: pointer;
                    font-size: 13px;
                    z-index: 1000;
                    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
                `;
                installButton.addEventListener('click', installApp);
                document.body.appendChild(installButton);
            }
        }

        async function installApp() {
            if (!deferredPrompt) return;

            deferredPrompt.prompt();
            const { outcome } = await deferredPrompt.userChoice;

            if (outcome === 'accepted') {
                console.log('PWA installed');
            }

            deferredPrompt = null;
            if (installButton) {
                installButton.remove();
                installButton = null;
            }
        }

        window.addEventListener('appinstalled', () => {
            if (installButton) {
                installButton.remove();
                installButton = null;
            }
            console.log('PWA was installed');
        });

        const urlParams = new URLSearchParams(window.location.search);
        const initialChannel = urlParams.get('channel') || '1';

        window.walkieTalkie = new WalkieTalkie({
            channel: initialChannel,
            configUrl: 'config.php'
        });

        __metrics.hook(window.walkieTalkie);

        walkieTalkie.init();

        walkieTalkie.on('channel_changed', (data) => {
            const newUrl = new URL(window.location);
            newUrl.searchParams.set('channel', data.channel);
            window.history.replaceState({}, '', newUrl);
        });
    </script>
<?php
// Include custom footer template if it exists
if (file_exists(__DIR__ . '/../templates/footer.php')) {
    include __DIR__ . '/../templates/footer.php';
}
?>
</body>
</html>