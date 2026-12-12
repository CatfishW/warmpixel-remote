#include <stddef.h>
#include <stdint.h>
#include <zlib.h>

uint16_t wpr_start_assets(const char *root, uint16_t preferred_port);
int32_t wpr_set_assets_root(const char *root);
int32_t wpr_verify_ed25519(const uint8_t key[32], const uint8_t *msg, size_t len, const uint8_t sig[64]);
