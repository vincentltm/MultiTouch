TARGET = multitouch_boot
ifeq ($(origin GCC_PATH), undefined)
  ifeq ($(shell command -v arm-none-eabi-gcc >/dev/null 2>&1 && echo yes),yes)
    GCC_PATH =
  else ifneq ($(wildcard $(HOME)/.pico-sdk/toolchain/14_2_Rel1/bin/arm-none-eabi-gcc),)
    GCC_PATH = $(HOME)/.pico-sdk/toolchain/14_2_Rel1/bin
  endif
endif

OPT = -Os -flto
LDFLAGS += -flto -Wl,--no-warn-rwx-segments
CPP_STANDARD = -std=gnu++17
C_DEFS += -DDAISY_NO_USB_HOST

LIBDAISY_DIR ?= ../../TouchBends/lib/libDaisy

CPP_SOURCES = \
    main.cpp \
    usb_dfu_qspi.cpp

C_SOURCES = \
    $(LIBDAISY_DIR)/Middlewares/ST/STM32_USB_Device_Library/Class/DFU/Src/usbd_dfu.c

C_INCLUDES = \
    -I../common \
    -I$(LIBDAISY_DIR)/Middlewares/ST/STM32_USB_Device_Library/Class/DFU/Inc

SYSTEM_FILES_DIR = $(LIBDAISY_DIR)/core
include $(SYSTEM_FILES_DIR)/Makefile
