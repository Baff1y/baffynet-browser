import sys
from PyQt5.QtCore import QUrl, Qt
from PyQt5.QtGui import QFont
from PyQt5.QtWidgets import (
    QApplication, QMainWindow, QWidget, QVBoxLayout,
    QTextEdit, QLineEdit, QSplitter
)
from PyQt5.QtWebEngineWidgets import QWebEngineView


class BaffyNet(QMainWindow):
    def __init__(self):
        super().__init__()

        self.setWindowTitle("BaffyNet 1.0 — Console WebEngine")
        self.setGeometry(200, 100, 1000, 650)

        # Default home page
        self.home_url = "https://baffynet.rf.gd"

        # Main layout
        central = QWidget()
        self.setCentralWidget(central)
        layout = QVBoxLayout(central)

        # Splitter (WebView top, Console bottom)
        self.splitter = QSplitter(Qt.Vertical)
        layout.addWidget(self.splitter)

        # WebView (hidden by default)
        self.webview = QWebEngineView()
        self.webview.setUrl(QUrl("about:blank"))
        self.splitter.addWidget(self.webview)
        self.webview_is_visible = False
        self.webview.hide()

        # Console output
        self.console_output = QTextEdit()
        self.console_output.setReadOnly(True)
        self.console_output.setFont(QFont("Consolas", 11))
        self.console_output.setStyleSheet(
            "background-color: #050505; color: #D0D0D0;"
        )
        self.splitter.addWidget(self.console_output)

        # Command input
        self.command_input = QLineEdit()
        self.command_input.setFont(QFont("Consolas", 11))
        self.command_input.setStyleSheet(
            "background-color: #101010; color: #00FF7F;"
        )
        self.command_input.returnPressed.connect(self.on_enter)
        layout.addWidget(self.command_input)

        # Print banner
        self.print_banner()

    # ---------- Console Output ----------

    def print_console(self, text):
        self.console_output.append(text)

    def print_banner(self):
        banner = (
            "================ BaffyNet 1.0 ================\n"
            " Console-first browser shell (PyQt5 WebEngine)\n"
            " Commands: help, open <url>, home, show, hide\n"
            "           reload, back, forward, clear, exit\n"
            "----------------------------------------------"
        )
        self.print_console(banner)

    # ---------- Command Handling ----------

    def on_enter(self):
        cmd = self.command_input.text().strip()
        if not cmd:
            return

        self.print_console(f"BaffyNet> {cmd}")
        self.command_input.clear()

        parts = cmd.split()
        command = parts[0].lower()
        args = parts[1:]

        if command == "help":
            self.cmd_help()
        elif command == "open":
            self.cmd_open(args)
        elif command == "home":
            self.cmd_home()
        elif command == "show":
            self.cmd_show()
        elif command == "hide":
            self.cmd_hide()
        elif command == "reload":
            self.cmd_reload()
        elif command == "back":
            self.cmd_back()
        elif command == "forward":
            self.cmd_forward()
        elif command == "clear":
            self.cmd_clear()
        elif command in ("exit", "quit"):
            self.close()
        else:
            self.print_console(f"[BaffyNet] Unknown command: {command}")

    # ---------- Commands ----------

    def cmd_help(self):
        self.print_console(
            "Available commands:\n"
            "  help              — show this message\n"
            "  open <url|query>  — open URL or Google search\n"
            "  home              — open home page\n"
            "  show              — show WebView\n"
            "  hide              — hide WebView\n"
            "  reload            — reload current page\n"
            "  back              — go back in history\n"
            "  forward           — go forward in history\n"
            "  clear             — clear console\n"
            "  exit              — exit BaffyNet"
        )

    def cmd_show(self):
        if not self.webview_is_visible:
            self.webview.show()
            self.webview_is_visible = True
            self.print_console("[BaffyNet] WebView shown")
        else:
            self.print_console("[BaffyNet] WebView already visible")

    def cmd_hide(self):
        if self.webview_is_visible:
            self.webview.hide()
            self.webview_is_visible = False
            self.print_console("[BaffyNet] WebView hidden")
        else:
            self.print_console("[BaffyNet] WebView already hidden")

    def cmd_open(self, args):
        if not args:
            self.print_console("[BaffyNet] Usage: open <url or search query>")
            return

        raw = " ".join(args)

        if "://" not in raw and "." not in raw:
            url = f"https://google.com/search?q={raw}"
        else:
            url = raw if "://" in raw else "http://" + raw

        self.cmd_show()
        self.print_console(f"[BaffyNet] Opening: {url}")
        self.webview.setUrl(QUrl(url))

    def cmd_home(self):
        self.cmd_show()
        self.print_console("[BaffyNet] Opening home page")
        self.webview.setUrl(QUrl(self.home_url))

    def cmd_reload(self):
        if self.webview_is_visible:
            self.webview.reload()
            self.print_console("[BaffyNet] Reloading page")
        else:
            self.print_console("[BaffyNet] WebView is hidden")

    def cmd_back(self):
        if self.webview_is_visible:
            if self.webview.history().canGoBack():
                self.webview.back()
                self.print_console("[BaffyNet] Going back")
            else:
                self.print_console("[BaffyNet] No previous page")
        else:
            self.print_console("[BaffyNet] WebView is hidden")

    def cmd_forward(self):
        if self.webview_is_visible:
            if self.webview.history().canGoForward():
                self.webview.forward()
                self.print_console("[BaffyNet] Going forward")
            else:
                self.print_console("[BaffyNet] No next page")
        else:
            self.print_console("[BaffyNet] WebView is hidden")

    def cmd_clear(self):
        self.console_output.clear()
        self.print_banner()


if __name__ == "__main__":
    app = QApplication(sys.argv)
    window = BaffyNet()
    window.show()
    sys.exit(app.exec_())