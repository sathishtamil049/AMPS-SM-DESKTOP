# AMPS-SM Dairy ERP — Windows Desktop (.EXE) v1.0.0

Official Windows Desktop wrapper with persistent COM Hardware Manager (Weighing Scale + Milk Analyzer), Silent PrintHost (2"/3"/4" Thermal & A4), System Tray companion mode, and self-hosted updates from `https://aavin.smitpark.co.in/api/desktop/app-update`.

## Features
- **Refresh (Keep Hardware):** Reloading or switching ERP screens never drops your COM Scale, Milk Analyzer, or Thermal Printer.
- **Persistent COM & TCP/Pi Bridge:** Supports Windows `COM1–COM30` (CH340/FTDI/CP2102/BT Virtual COM) and Raspberry Pi 3B+ TCP sockets, auto-reconnect, Tare command, and all analyzer brand decoders (Lactoscan, Ekomilk, Eko Pro BCD, Essae, REIL, Everest, Merry Dairy, Master Eco).
- **Silent Zero-Dialog PrintHost (`http://127.0.0.1:19876`):** Assign separate Windows printers for 2"/3"/4" Thermal Slips (Tamil + English Unicode) and A4 Reports / Letterheads.
- **System Tray Companion:** Minimizing to tray keeps PrintHost running even if you also use Chrome/Edge.

## Build on GitHub Actions (Recommended — Zero Local Setup)
1. Create a GitHub repository (e.g., `AMPS-SM-Desktop`) and push this folder to `main`.
2. Open **GitHub → Actions → Build AMPS-SM Windows Desktop (.EXE)**.
3. Download **`AMPS-SM-Windows-Desktop-EXE`** artifact containing:
   - `AMPS_SM_Desktop_Setup_v1.0.0.exe` (NSIS Installer with Desktop & Start Menu shortcuts)
   - `AMPS_SM_Desktop_Portable_v1.0.0.exe` (Single-file Portable EXE)
4. Upload the `.exe` in **Web ERP → Settings → 7. App Updates → Windows PC Desktop (.EXE)** so your homepage **Download PC (.EXE)** button and auto-updater go live.

## Build Locally on Windows
Double-click `build_local_windows.bat` (requires Node.js 20 LTS).
