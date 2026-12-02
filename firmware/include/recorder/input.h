#pragma once

#include <Arduino.h>

namespace cardputer_recorder {

struct InputEvent {
    bool g0 = false;
    bool left = false;
    bool right = false;
    bool up = false;
    bool down = false;
    bool speedDown = false;
    bool speedUp = false;
    bool confirm = false;
    bool back = false;
    bool fail = false;
    bool record = false;
    bool deletePressed = false;
    bool settings = false;
    bool help = false;
    bool sync = false;
    bool list = false;  // T: the recordings list
    bool lock = false;  // L: lock or unlock in the list
    char primaryKey = '\0';
    String text;
};

class InputController {
public:
    InputEvent poll();

private:
    bool settingsHoldReported_ = false;
};

}  // namespace cardputer_recorder
