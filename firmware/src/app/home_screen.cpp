#include "recorder/recorder_app.h"

#include "recorder/app/app_shared.h"

// Home: the screen after boot and after a recording is saved. Shows the
// battery (with a warning before it is too low to record), how many
// recordings there are and how many are not synced, and the mic mode.
// R records and T opens the recordings list from here and from every other
// screen that does not use those keys (see handleGlobalKeys).

namespace cardputer_recorder {
namespace {

// Below this the home screen warns to charge soon, before the auto-save
// level (Settings > Low battery save) is reached.
constexpr int kBatteryWarnPercent = 20;

}  // namespace

void RecorderApp::goHome(const String& message)
{
    deleteConfirm_ = false;
    deleteConfirmName_ = "";
    state_ = State::kHome;
    message_ = message;  // empty clears messages left by other screens
    forceRedraw_ = true;
}

void RecorderApp::openLibrary()
{
    deleteConfirm_ = false;
    deleteConfirmName_ = "";
    if (storage_.isMounted() || storage_.remount()) {
        scanFiles();
    }
    state_ = State::kBrowsing;
    message_ = "ESC home.";
    forceRedraw_ = true;
}

bool RecorderApp::handleGlobalKeys(const InputEvent& event)
{
    // Recording, saving, sync and pairing return before this, and rename
    // types letters, so R and T belong to it there.
    if (state_ == State::kRename || (!event.record && !event.list)) {
        return false;
    }
    if (state_ == State::kSettings) {
        closeSettings();
    } else if (state_ == State::kPlaying) {
        stopPlayback();
    }
    if (event.record) {
        deleteConfirm_ = false;
        deleteConfirmName_ = "";
        // A refusal such as low battery sets message_; only home shows it
        // (the list, help and settings screens do not).
        if (!startRecording() && state_ != State::kError) {
            const String refusal = message_;
            goHome(refusal);
        }
    } else {
        openLibrary();
    }
    return true;
}

void RecorderApp::handleHomeInput(const InputEvent& event)
{
    if (event.g0) {
        enterScreenSaver(true);
    } else if (event.settings) {
        openSettings();
    } else if (event.help) {
        openHelp();
    } else if (event.confirm) {
        openLibrary();
    } else if (event.up || event.down) {
        // Arrows go straight into the list and start moving: Down from the
        // newest recording, Up wrapping to the oldest. Left/Right (lock,
        // rename in the list) stay unused here.
        openLibrary();
        if (!files_.empty()) {
            selected_ =
                event.down ? 0 : static_cast<int>(files_.size()) - 1;
        }
    } else if (event.sync) {
        startSync();
    }
}

void RecorderApp::drawHomeScreen()
{
    auto& display = recorderCanvas;
    constexpr std::uint16_t background = 0x0841;
    constexpr std::uint16_t panel = 0x10C3;
    constexpr std::uint16_t muted = 0x8410;
    // The canvas is 8-bit RGB332 (lgfx truncates RGB565 to it), so dark
    // greys become olive and there is no true dark grey. Tiles are deep navy
    // (0, 0, 85): the darkest step that still reads as a tile on the black
    // background, so they stay quiet. No border; grey labels, white values.
    constexpr std::uint16_t tile = 0x00E8;
    constexpr std::uint16_t tileLabel = muted;
    constexpr std::uint16_t accent = 0x05FF;
    constexpr std::uint16_t good = 0x2E8A;  // soft green

    const bool external = power_.externalPowerLikely(battery_);
    const int level = battery_.valid ? battery_.levelPercent : -1;
    const bool tooLow = battery_.valid && settings_.lowBatterySavePercent > 0 &&
                        level <= settings_.lowBatterySavePercent;
    const bool low = battery_.valid && level <= kBatteryWarnPercent;
    const std::uint16_t levelColor =
        !battery_.valid ? muted
                        : (tooLow || level <= 10 ? TFT_RED
                                                 : (low ? TFT_YELLOW : good));

    // Status line: small battery, percent and volts on the left, mic mode on
    // the right.
    constexpr int kStatusY = 30;
    constexpr int kIconX = 10;
    constexpr int kIconW = 18;
    constexpr int kIconH = 9;
    display.drawRect(kIconX, kStatusY, kIconW, kIconH, TFT_LIGHTGREY);
    display.fillRect(kIconX + kIconW, kStatusY + 3, 2, kIconH - 6,
                     TFT_LIGHTGREY);
    if (battery_.valid) {
        const int clamped = level < 0 ? 0 : (level > 100 ? 100 : level);
        const int fill = (kIconW - 4) * clamped / 100;
        display.fillRect(kIconX + 2, kStatusY + 2, fill > 0 ? fill : 1,
                         kIconH - 4, levelColor);
    }
    display.setTextFont(1);
    display.setTextDatum(top_left);
    display.setCursor(kIconX + kIconW + 7, kStatusY + 1);
    if (battery_.valid) {
        display.setTextColor(levelColor, background);
        display.printf("%d%%", level);
        display.setTextColor(muted, background);
        display.printf("  %d.%02dV", battery_.voltageMv / 1000,
                       (battery_.voltageMv % 1000) / 10);
    } else {
        display.setTextColor(muted, background);
        display.print("battery --");
    }
    if (external) {
        display.setTextColor(accent, background);
        display.print("  USB");
    }
    String micMode = micModeText(settings_.micMode);
    micMode.toUpperCase();
    display.setTextDatum(top_right);
    display.setTextColor(muted, background);
    display.drawString("MIC " + micMode, display.width() - 10,
                       kStatusY + 1);

    // Two tiles: how many recordings, how many still to sync.
    constexpr int kTileY = 45;
    constexpr int kTileH = 40;
    constexpr int kGap = 8;
    const int tileW = (display.width() - 16 - kGap) / 2;
    const int leftX = 8;
    const int rightX = leftX + tileW + kGap;
    for (const int x : {leftX, rightX}) {
        display.fillRoundRect(x, kTileY, tileW, kTileH, 6, tile);
    }
    auto label = [&](int x, const char* text) {
        display.setTextFont(1);
        display.setTextDatum(top_left);
        display.setTextColor(tileLabel, tile);
        display.drawString(text, x + 8, kTileY + 6);
    };
    auto bigValue = [&](int x, const String& text, std::uint16_t color) {
        display.setTextFont(4);
        display.setTextDatum(top_left);
        display.setTextColor(color, tile);
        display.drawString(text, x + 7, kTileY + 15);
    };
    auto smallValue = [&](int x, const char* text, std::uint16_t color) {
        display.setTextFont(2);
        display.setTextDatum(top_left);
        display.setTextColor(color, tile);
        display.drawString(text, x + 8, kTileY + 19);
    };

    if (storage_.isMounted()) {
        label(leftX, "RECORDINGS");
        bigValue(leftX, String(static_cast<unsigned long>(files_.size())),
                 TFT_WHITE);
        // Free space, bottom right of the tile.
        const std::uint64_t capacity = storage_.capacityBytes();
        const std::uint64_t used = storage_.usedBytes();
        if (capacity > 0 && used <= capacity) {
            display.setTextFont(1);
            display.setTextDatum(bottom_right);
            display.setTextColor(tileLabel, tile);
            display.drawString(formatByteCount(capacity - used) + " free",
                               leftX + tileW - 7, kTileY + kTileH - 6);
            display.setTextDatum(top_left);
        }
    } else {
        label(leftX, "RECORDINGS");
        smallValue(leftX, "No SD card", TFT_RED);
    }

    label(rightX, "WAITING TO SYNC");
    if (!peer_.paired) {
        smallValue(rightX, "Not paired", tileLabel);
    } else if (libraryUnsynced_ == 0) {
        smallValue(rightX, "All synced", good);
    } else {
        bigValue(rightX,
                 String(static_cast<unsigned long>(libraryUnsynced_)),
                 TFT_WHITE);
    }

    // Battery warning first, then the last message (e.g. "Saved 312 KB").
    display.setTextFont(1);
    display.setTextDatum(top_left);
    int lineY = 90;
    const char* warning = nullptr;
    std::uint16_t warningColor = TFT_YELLOW;
    if (tooLow && !external) {
        warning = "Battery too low to record. Charge now.";
        warningColor = TFT_RED;
    } else if (low && !external) {
        warning = "Battery low. Charge soon.";
    }
    if (warning != nullptr) {
        display.setTextColor(warningColor, background);
        display.setCursor(10, lineY);
        display.print(warning);
        lineY += 11;
    }
    if (message_.length() > 0 && lineY <= 101) {
        display.setTextColor(muted, background);
        display.setCursor(10, lineY);
        display.print(message_);
    }

    display.fillRect(0, 111, display.width(), 24, panel);
    display.setTextFont(1);
    display.fillCircle(12, 123, 3, TFT_RED);
    display.setTextColor(TFT_WHITE, panel);
    display.setCursor(20, 120);
    display.print("R RECORD");
    display.setTextDatum(top_center);
    display.setTextColor(accent, panel);
    display.drawString("T RECORDINGS", display.width() / 2 + 6, 120);
    display.setTextDatum(top_right);
    display.setTextColor(muted, panel);
    display.drawString("H HELP", display.width() - 8, 120);
    display.setTextDatum(top_left);
}

}  // namespace cardputer_recorder
