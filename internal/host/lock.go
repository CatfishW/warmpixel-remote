package host

import "github.com/CatfishW/warmpixel-remote/internal/native"

func lockHost() { native.Power(0) }
