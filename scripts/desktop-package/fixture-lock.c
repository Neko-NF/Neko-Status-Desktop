/* Isolated Wine fixture. Compiled only by lab.py, never packaged. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

int wmain(int argc, wchar_t **argv) {
    char expected[128], marker[128] = {0};
    DWORD length = GetEnvironmentVariableA("NEKO_DISPOSABLE_PACKAGE", expected, sizeof(expected));
    if (argc != 2 || length < 8 || length >= sizeof(expected)) return 1;
    FILE *check = fopen("C:\\neko-private-package-test", "rb");
    if (!check || fread(marker, 1, sizeof(marker), check) != length
            || memcmp(expected, marker, length)) return 2;
    fclose(check);

    HANDLE held;
    if (!wcscmp(argv[1], L"setup")) {
        held = CreateMutexW(NULL, TRUE, L"Local\\NekoNextSetup-v2");
    } else if (!wcscmp(argv[1], L"client")) {
        held = CreateMutexW(NULL, TRUE, L"Local\\NekoDesktopNext-v2");
    } else {
        if (wcsncmp(argv[1], L"C:\\", 3)) return 3;
        held = CreateFileW(argv[1], GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
    }
    if (!held || held == INVALID_HANDLE_VALUE) return 4;
    HANDLE ready = CreateFileW(L"C:\\neko-package-ready", GENERIC_WRITE, 0,
                               NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (ready == INVALID_HANDLE_VALUE) return 5;
    CloseHandle(ready);
    (void)getchar();
    CloseHandle(held);
    return 0;
}
