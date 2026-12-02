#include "recorder/recorder_app.h"

#include "recorder/app/app_shared.h"

namespace cardputer_recorder {

void RecorderApp::begin()
{
    Serial.begin(115200);
    if (!board_.begin()) {
        setError("Cardputer ADV required.");
        return;
    }

    audio_.begin();
    power_.begin();
    loadSettings();
    if (!identity_.begin()) {
        Serial.println("[RECORDER] Device identity unavailable.");
    }
    peerStore_.load(peer_);
    updateBattery(true);
    auto& display = M5Cardputer.Display;
    display.setRotation(1);
    applyBrightness();
    display.fillScreen(TFT_BLACK);
    display.setTextWrap(false);
    recorderCanvas.setColorDepth(8);
    recorderCanvas.createSprite(display.width(), display.height());
    recorderCanvas.setTextWrap(false);
    resetScreenSaverTimer();

    // Splash while the card mounts (see app/splash.cpp).
    const unsigned long splashStartedMs = millis();
    drawSplash("Starting...", splashStartedMs);
    const char* splashStatus = "Ready";
    if (!storage_.begin()) {
        setError("Insert a writable microSD card.");
        splashStatus = "No microSD card";
    } else {
        drawSplash("Reading card...", splashStartedMs);
        scanFiles();
        refreshUnsyncedCount();
        message_ = "Hold G0 for settings.";
        splashStatus = "SD card ready";
    }
    holdSplash(splashStatus, splashStartedMs);
    resetScreenSaverTimer();
    forceRedraw_ = true;
    draw();
}

void RecorderApp::update()
{
    board_.update();
    storage_.update();
    audio_.update();
    power_.update();
    updateBattery();

    const InputEvent event = input_.poll();
    handleInput(event);
    serviceScreenSaver();

    if (state_ == State::kRecording) {
        serviceRecording();
    } else if (state_ == State::kSaving) {
        serviceSaving();
    } else if (state_ == State::kPlaying) {
        servicePlayback();
    } else if (state_ == State::kSyncing) {
        serviceSync();
    } else if (state_ == State::kPairing) {
        servicePairing();
    } else if (state_ == State::kBrowsing || state_ == State::kHome) {
        serviceAutoSync();
    }

    draw();
    delay(1);
}

void RecorderApp::handleInput(const InputEvent& event)
{
    const bool hasInput = anyInput(event);
    if (hasInput) {
        if (screenSaverState_ != ScreenSaverState::kAwake) {
            handleScreenSaverWake(event);
            resetScreenSaverTimer();
            return;
        }
        resetScreenSaverTimer();
    }

    if (state_ == State::kRecording) {
        if (event.g0) {
            enterScreenSaver(true);
            return;
        }
        if (millis() - operationStartedMs_ >=
                kRecordingStopGuardMs &&
            (event.confirm || event.back || event.record)) {
            stopRecording(true);
        }
        return;
    }
    if (state_ == State::kSaving) {
        return;
    }
    if (state_ == State::kSyncing) {
        handleSyncInput(event);
        return;
    }
    if (state_ == State::kPairing) {
        handlePairingInput(event);
        return;
    }
    if (handleGlobalKeys(event)) {
        return;
    }
    if (state_ == State::kHome) {
        handleHomeInput(event);
        return;
    }
    if (state_ == State::kSettings) {
        handleSettingsInput(event);
        return;
    }
    if (state_ == State::kHelp) {
        handleHelpInput(event);
        return;
    }
    if (state_ == State::kRename) {
        handleRenameInput(event);
        return;
    }
    if (state_ == State::kPlaying) {
        if (event.g0) {
            enterScreenSaver(true);
            return;
        }
        if (event.up) {
            adjustVolume(16);
        } else if (event.down) {
            adjustVolume(-16);
        }
        if (event.left) {
            seekPlayback(-settings_.seekStepSeconds);
        } else if (event.right) {
            seekPlayback(settings_.seekStepSeconds);
        }
        if (event.speedDown) {
            changePlaybackSpeed(-1);
        } else if (event.speedUp) {
            changePlaybackSpeed(1);
        }
        if (event.confirm) {
            togglePlaybackPause();
        } else if (event.back) {
            stopPlayback();
        }
        return;
    }
    if (state_ == State::kError) {
        if (event.confirm) {
            if (storage_.remount()) {
                scanFiles();
                refreshUnsyncedCount();
                goHome("Storage ready.");
            }
        }
        return;
    }

    if (event.g0) {
        enterScreenSaver(true);
        return;
    }
    if (event.settings) {
        openSettings();
        return;
    }
    if (event.help) {
        openHelp();
        return;
    }
    // Esc and Left (`,`) go back home; Left no longer locks (L does).
    if ((event.back || event.left) && !deleteConfirm_) {
        goHome("");  // clears list messages such as "Locked ..." 
        return;
    }
    if (deleteConfirm_ && (event.back || event.up || event.down ||
                           event.left || event.right || event.record ||
                           event.g0 || event.settings)) {
        deleteConfirm_ = false;
        deleteConfirmName_ = "";
        message_ = "Delete canceled.";
        forceRedraw_ = true;
    }
    if (deleteConfirm_ && event.confirm) {
        deleteSelected();
    } else if (event.up && !files_.empty()) {
        selected_ =
            (selected_ + static_cast<int>(files_.size()) - 1) %
            static_cast<int>(files_.size());
        deleteConfirm_ = false;
        forceRedraw_ = true;
    } else if (event.down && !files_.empty()) {
        selected_ = (selected_ + 1) % static_cast<int>(files_.size());
        deleteConfirm_ = false;
        forceRedraw_ = true;
    } else if (event.lock && !files_.empty()) {
        toggleLockSelected();
    } else if (event.right && !files_.empty()) {
        beginRenameSelected();
    } else if (event.record) {
        startRecording();
    } else if (event.sync) {
        startSync();
    } else if (event.confirm && !files_.empty()) {
        startPlayback();
    } else if (event.deletePressed && !files_.empty()) {
        deleteSelected();
    }
}

void RecorderApp::openHelp()
{
    menuReturnState_ =
        state_ == State::kBrowsing ? State::kBrowsing : State::kHome;
    helpPage_ = 0;
    deleteConfirm_ = false;
    deleteConfirmName_ = "";
    state_ = State::kHelp;
    message_ = "Help";
    forceRedraw_ = true;
}

void RecorderApp::handleHelpInput(const InputEvent& event)
{
    constexpr std::uint8_t kHelpPageCount = 5;
    if (event.back || event.confirm || event.help) {
        state_ = menuReturnState_;
        message_ = "Help closed.";
        forceRedraw_ = true;
        return;
    }
    if (event.left || event.up) {
        helpPage_ = static_cast<std::uint8_t>(
            (helpPage_ + kHelpPageCount - 1) % kHelpPageCount);
        forceRedraw_ = true;
    } else if (event.right || event.down) {
        helpPage_ =
            static_cast<std::uint8_t>((helpPage_ + 1) % kHelpPageCount);
        forceRedraw_ = true;
    }
}

void RecorderApp::updateBattery(bool force)
{
    const unsigned long now = millis();
    if (!force && now - lastBatteryReadMs_ < 5000) {
        return;
    }
    lastBatteryReadMs_ = now;
    battery_ = power_.readBattery();
    if (shouldAutoSaveForLowBattery() &&
        !power_.externalPowerLikely(battery_)) {
        if (lowBatteryReadings_ < 255) {
            ++lowBatteryReadings_;
        }
    } else {
        lowBatteryReadings_ = 0;
    }
    forceRedraw_ = true;
}

bool RecorderApp::shouldAutoSaveForLowBattery() const
{
    return settings_.lowBatterySavePercent > 0 && battery_.valid &&
           battery_.levelPercent <= settings_.lowBatterySavePercent;
}

bool RecorderApp::lowBatteryConfirmed() const
{
    return lowBatteryReadings_ >= kLowBatteryConfirmReadings;
}

void RecorderApp::setError(const String& message)
{
    if (state_ == State::kRecording) {
        stopRecording(false);
    } else if (state_ == State::kPlaying) {
        stopPlayback();
    } else if (state_ == State::kSyncing) {
        syncServer_.end();
        wifi_.end();
        resetPairSession();
        pairForSync_ = false;
        ble_.end();
    } else if (state_ == State::kPairing) {
        resetPairSession();
        ble_.end();
        wifi_.end();
    }
    state_ = State::kError;
    message_ = message;
    forceRedraw_ = true;
    Serial.println("[RECORDER] " + message);
}

}  // namespace cardputer_recorder
