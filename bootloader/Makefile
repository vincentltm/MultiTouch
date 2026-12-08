TARGET = multitouch_boot
GCC_PATH ?= /Users/vmaurer/.pico-sdk/toolchain/14_2_Rel1/bin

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
