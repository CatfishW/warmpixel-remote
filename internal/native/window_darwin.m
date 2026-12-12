// window_darwin.m — the desktop app shell on macOS.
//
// Main window: WKWebView below a transparent, theme-tinted title bar (content
// never slides under the traffic lights). Menu-bar item: left click opens a
// pixel popover (its own WKWebView on ?view=tray), right click a small menu;
// the icon shows online / offline / being-controlled.
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

@interface WPRAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, NSPopoverDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *web;
@property(nonatomic, strong) NSStatusItem *status;
@property(nonatomic, strong) NSPopover *popover;
@property(nonatomic, strong) WKWebView *trayWeb;
@property(nonatomic, strong) NSMenu *statusMenu;
@property(nonatomic, strong) NSMenuItem *codeItem;
@property(nonatomic, strong) NSMenuItem *passItem;
@property(nonatomic, copy) NSString *url;
@property(nonatomic) int iconState; // 0 offline, 1 online, 2 controlled
@property(nonatomic) BOOL inSession;
@property(nonatomic, strong) id playbackActivity;
@property(nonatomic) BOOL hasSavedHomeFrame;
@property(nonatomic) NSRect savedHomeFrame;
@property(nonatomic, strong) NSColor *savedHomeBg;
@property(nonatomic, strong) NSAppearance *savedHomeAppearance;
@property(nonatomic) double lastVideoAspect;
@end

static WPRAppDelegate *g_app;

// ---- pixel template icons (menu bar renders them in the system colour)

static NSImage *pixel_icon(const char **rows) {
	NSImage *img = [NSImage imageWithSize:NSMakeSize(16, 16)
	                              flipped:YES
	                       drawingHandler:^BOOL(NSRect r) {
		                       for (int y = 0; y < 16; y++) {
			                       for (int x = 0; x < 16 && rows[y][x]; x++) {
				                       char c = rows[y][x];
				                       if (c == '.') continue;
				                       [[NSColor colorWithWhite:0 alpha:(c == 'k' ? 1.0 : 0.45)] setFill];
				                       NSRectFill(NSMakeRect(x, y, 1, 1));
			                       }
		                       }
		                       return YES;
	                       }];
	img.template = YES;
	return img;
}

static const char *ICON_ONLINE[] = {
	"................", "................", ".kkkkkkkkkkkkkk.", ".kkkkkkkkkkkkkk.", ".kk..........kk.", ".kk.......k..kk.",
	".kk......kk..kk.", ".kk..k..kk...kk.", ".kk..kkkk....kk.", ".kk...kk.....kk.", ".kkkkkkkkkkkkkk.", ".kkkkkkkkkkkkkk.",
	".......kk.......", ".....kkkkkk.....", "................", "................",
};
static const char *ICON_OFFLINE[] = {
	"................", "................", ".kkkkkkkkkkkkkk.", ".kkkkkkkkkkkkkk.", ".kk..........kk.", ".kk.s......s.kk.",
	".kk..s....s..kk.", ".kk...s..s...kk.", ".kk....ss....kk.", ".kk...s..s...kk.", ".kkkkkkkkkkkkkk.", ".kkkkkkkkkkkkkk.",
	".......kk.......", ".....kkkkkk.....", "................", "................",
};
static const char *ICON_LIVE[] = {
	"................", "................", ".kkkkkkkkkkkkkk.", ".kkkkkkkkkkkkkk.", ".kk..........kk.", ".kk...kkkk...kk.",
	".kk.kk....kk.kk.", ".kkk...kk...kkk.", ".kk.kk....kk.kk.", ".kk...kkkk...kk.", ".kkkkkkkkkkkkkk.", ".kkkkkkkkkkkkkk.",
	".......kk.......", ".....kkkkkk.....", "................", "................",
};

static NSColor *hex_color(NSString *hex) {
	unsigned v = 0;
	NSString *h = [hex stringByReplacingOccurrencesOfString:@"#" withString:@""];
	if (h.length != 6 || ![[NSScanner scannerWithString:h] scanHexInt:&v]) return nil;
	return [NSColor colorWithSRGBRed:((v >> 16) & 0xff) / 255.0 green:((v >> 8) & 0xff) / 255.0 blue:(v & 0xff) / 255.0 alpha:1];
}

static int screen_refresh_hz(NSWindow *win) {
	NSScreen *screen = win.screen ?: NSScreen.mainScreen ?: NSScreen.screens.firstObject;
	if (!screen) return 60;
	if (@available(macOS 12.0, *)) {
		NSInteger hz = screen.maximumFramesPerSecond;
		if (hz > 0) return (int)hz;
	}
	return 60;
}

// WebKit defaults PreferPageRenderingUpdatesNear60FPSEnabled=YES on macOS, throttling
// WKWebView compositor / rAF / rVFC / cursor updates to 60 Hz even on 120 Hz ProMotion.
// Disable it safely via runtime lookup so live remote sessions render at full native Hz.
static void disable_webkit_60fps_cap(WKPreferences *prefs) {
	if (!prefs) return;
	@try {
		SEL listSels[2] = { NSSelectorFromString(@"_features"), NSSelectorFromString(@"_experimentalFeatures") };
		SEL setSels[2] = { NSSelectorFromString(@"_setEnabled:forFeature:"), NSSelectorFromString(@"_setEnabled:forExperimentalFeature:") };
		for (int i = 0; i < 2; i++) {
			if (![WKPreferences respondsToSelector:listSels[i]] || ![prefs respondsToSelector:setSels[i]]) continue;
			NSArray *(*listFn)(id, SEL) = (NSArray *(*)(id, SEL))[WKPreferences methodForSelector:listSels[i]];
			void (*setFn)(id, SEL, BOOL, id) = (void (*)(id, SEL, BOOL, id))[prefs methodForSelector:setSels[i]];
			NSArray *features = listFn(WKPreferences.class, listSels[i]);
			for (id feat in features) {
				NSString *key = [feat valueForKey:@"key"];
				if ([key isEqualToString:@"PreferPageRenderingUpdatesNear60FPSEnabled"]) {
					setFn(prefs, setSels[i], NO, feat);
					return;
				}
			}
		}
	} @catch (NSException *e) {
	}
}

@implementation WPRAppDelegate

- (WKWebViewConfiguration *)webConfig {
	WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
	cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
	[cfg.userContentController addScriptMessageHandler:self name:@"wpr"];
	@try {
		[cfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
		[cfg.preferences setValue:@YES forKey:@"fullScreenEnabled"];
	} @catch (NSException *e) {
	}
	disable_webkit_60fps_cap(cfg.preferences);
	return cfg;
}

- (void)buildMenu {
	NSMenu *bar = [NSMenu new];
	NSMenuItem *appItem = [NSMenuItem new];
	[bar addItem:appItem];
	NSMenu *appMenu = [NSMenu new];
	[appMenu addItemWithTitle:@"关于 Warmpixel Remote" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
	[appMenu addItem:[NSMenuItem separatorItem]];
	NSMenuItem *prefs = [appMenu addItemWithTitle:@"设置…" action:@selector(openSettings) keyEquivalent:@","];
	prefs.target = self;
	[appMenu addItem:[NSMenuItem separatorItem]];
	NSMenuItem *hide = [appMenu addItemWithTitle:@"关闭窗口（保持在线）" action:@selector(hideWindow) keyEquivalent:@"w"];
	hide.target = self;
	[appMenu addItemWithTitle:@"退出 Warmpixel Remote" action:@selector(terminate:) keyEquivalent:@"q"];
	appItem.submenu = appMenu;
	// Edit menu: required for ⌘C / ⌘V / ⌘A inside WKWebView text fields.
	NSMenuItem *editItem = [NSMenuItem new];
	[bar addItem:editItem];
	NSMenu *edit = [[NSMenu alloc] initWithTitle:@"编辑"];
	[edit addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
	[edit addItem:[NSMenuItem separatorItem]];
	[edit addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
	[edit addItemWithTitle:@"复制" action:@selector(copy:) keyEquivalent:@"c"];
	[edit addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
	[edit addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
	editItem.submenu = edit;
	NSMenuItem *viewItem = [NSMenuItem new];
	[bar addItem:viewItem];
	NSMenu *view = [[NSMenu alloc] initWithTitle:@"显示"];
	NSMenuItem *fs = [view addItemWithTitle:@"进入全屏" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
	fs.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;
	NSMenuItem *rl = [view addItemWithTitle:@"重新载入" action:@selector(reload) keyEquivalent:@"r"];
	rl.target = self;
	viewItem.submenu = view;
	NSMenuItem *winItem = [NSMenuItem new];
	[bar addItem:winItem];
	NSMenu *win = [[NSMenu alloc] initWithTitle:@"窗口"];
	[win addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
	[win addItemWithTitle:@"缩放" action:@selector(performZoom:) keyEquivalent:@""];
	NSApp.windowsMenu = win;
	winItem.submenu = win;
	NSApp.mainMenu = bar;
}

- (void)buildStatusItem {
	self.status = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
	self.status.button.image = pixel_icon(ICON_OFFLINE);
	self.status.button.toolTip = @"Warmpixel Remote";
	self.status.button.target = self;
	self.status.button.action = @selector(statusClicked:);
	[self.status.button sendActionOn:NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp];

	// Right-click menu: the essentials, also reachable without the popover.
	NSMenu *m = [NSMenu new];
	self.codeItem = [[NSMenuItem alloc] initWithTitle:@"复制设备代码" action:@selector(copyCode) keyEquivalent:@""];
	self.passItem = [[NSMenuItem alloc] initWithTitle:@"复制验证码" action:@selector(copyPass) keyEquivalent:@""];
	self.codeItem.target = self;
	self.passItem.target = self;
	[m addItem:self.codeItem];
	[m addItem:self.passItem];
	[m addItem:[NSMenuItem separatorItem]];
	NSMenuItem *open = [[NSMenuItem alloc] initWithTitle:@"打开主窗口" action:@selector(showWindow) keyEquivalent:@""];
	open.target = self;
	[m addItem:open];
	[m addItem:[NSMenuItem separatorItem]];
	[m addItemWithTitle:@"退出 Warmpixel Remote" action:@selector(terminate:) keyEquivalent:@"q"];
	self.statusMenu = m;

	self.popover = [NSPopover new];
	self.popover.behavior = NSPopoverBehaviorTransient;
	self.popover.animates = YES;
	self.popover.delegate = self;
	NSViewController *vc = [NSViewController new];
	self.trayWeb = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 340, 460) configuration:[self webConfig]];
	self.trayWeb.UIDelegate = self;
	[self.trayWeb setValue:@NO forKey:@"drawsBackground"];
	vc.view = self.trayWeb;
	self.popover.contentViewController = vc;
	self.popover.contentSize = NSMakeSize(340, 460);
	NSString *sep = [self.url containsString:@"?"] ? @"&" : @"?";
	[self.trayWeb loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:[self.url stringByAppendingFormat:@"%@view=tray", sep]]]];
}

- (void)statusClicked:(id)sender {
	NSEvent *e = NSApp.currentEvent;
	if (e.type == NSEventTypeRightMouseUp || (e.modifierFlags & NSEventModifierFlagControl)) {
		[self.status popUpStatusItemMenu:self.statusMenu];
		return;
	}
	if (self.popover.shown) {
		[self.popover performClose:nil];
		return;
	}
	[self.popover showRelativeToRect:self.status.button.bounds ofView:self.status.button preferredEdge:NSRectEdgeMinY];
	[self.popover.contentViewController.view.window makeKeyWindow];
	[self.trayWeb evaluateJavaScript:@"document.dispatchEvent(new Event('visibilitychange'))" completionHandler:nil];
}

- (void)copyText:(NSString *)text {
	if (!text.length) return;
	[NSPasteboard.generalPasteboard clearContents];
	[NSPasteboard.generalPasteboard setString:text forType:NSPasteboardTypeString];
}
- (void)copyCode {
	[self copyText:[self.codeItem.representedObject description]];
}
- (void)copyPass {
	[self copyText:[self.passItem.representedObject description]];
}

- (void)buildWindow {
	NSRect frame = NSMakeRect(0, 0, 1120, 780);
	// No full-size content view: the web page starts below the title bar, so the
	// traffic lights get their own strip instead of covering the UI.
	self.window = [[NSWindow alloc] initWithContentRect:frame
	                                          styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
	                                                    NSWindowStyleMaskResizable
	                                            backing:NSBackingStoreBuffered
	                                              defer:NO];
	self.window.title = @"Warmpixel Remote";
	self.window.titleVisibility = NSWindowTitleHidden;
	self.window.titlebarAppearsTransparent = YES;
	if (@available(macOS 11.0, *)) self.window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
	self.window.minSize = NSMakeSize(440, 560);
	self.window.backgroundColor = hex_color(@"#f3ead8");
	self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
	self.window.releasedWhenClosed = NO;
	self.window.delegate = self;
	self.window.frameAutosaveName = @"WarmpixelRemoteMain";
	[self.window center];
	WKWebViewConfiguration *cfg = [self webConfig];
	int hz = screen_refresh_hz(self.window);
	[self installRefreshHzScript:hz onController:cfg.userContentController];
	self.web = [[WKWebView alloc] initWithFrame:frame configuration:cfg];
	self.web.UIDelegate = self;
	self.web.navigationDelegate = self;
	self.web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
	if (@available(macOS 13.3, *)) self.web.inspectable = getenv("WPR_WEB_INSPECT") != NULL;
	[self.web setValue:@NO forKey:@"drawsBackground"];
	self.window.contentView = self.web;
	[self.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:self.url]]];
}

- (void)installRefreshHzScript:(int)hz onController:(WKUserContentController *)uc {
	if (!uc) return;
	[uc removeAllUserScripts];
	[uc addUserScript:[[WKUserScript alloc]
	                      initWithSource:[NSString stringWithFormat:@"window.__wprRefreshHz = %d;", hz]
	                       injectionTime:WKUserScriptInjectionTimeAtDocumentStart
	                    forMainFrameOnly:YES]];
}

- (void)pushRefreshHz {
	if (!self.web || !self.window) return;
	int hz = screen_refresh_hz(self.window);
	[self installRefreshHzScript:hz onController:self.web.configuration.userContentController];
	NSString *js = [NSString stringWithFormat:@"window.__wprRefreshHz = %d; window.dispatchEvent(new CustomEvent('wpr-refresh-hz',{detail:%d}));", hz, hz];
	[self.web evaluateJavaScript:js completionHandler:nil];
}

- (void)windowDidChangeScreen:(NSNotification *)notification {
	[self pushRefreshHz];
}

- (void)windowDidChangeScreenProfile:(NSNotification *)notification {
	[self pushRefreshHz];
}

// Restrict the latency-sensitive scheduling hint to foreground playback.
// Never hold the activity while the window is hidden or only serving as a host.
- (void)updatePlaybackActivity {
	BOOL active = self.inSession && self.window.isKeyWindow;
	if (active && !self.playbackActivity) {
		self.playbackActivity = [NSProcessInfo.processInfo beginActivityWithOptions:
		    NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical
		    reason:@"Interactive remote desktop"];
	} else if (!active && self.playbackActivity) {
		[NSProcessInfo.processInfo endActivity:self.playbackActivity];
		self.playbackActivity = nil;
	}
}

- (void)windowDidBecomeKey:(NSNotification *)notification {
	[self updatePlaybackActivity];
	[self pushRefreshHz];
}

- (void)windowDidResignKey:(NSNotification *)notification {
	[self updatePlaybackActivity];
}

- (void)applicationDidChangeScreenParameters:(NSNotification *)notification {
	[self pushRefreshHz];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
	if (webView == self.web) [self pushRefreshHz];
}

- (void)showWindow {
	[NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
	if (!self.window) [self buildWindow];
	[self.window makeKeyAndOrderFront:nil];
	[NSApp activateIgnoringOtherApps:YES];
}
- (void)openSettings {
	[self showWindow];
	[self.web evaluateJavaScript:@"window.dispatchEvent(new CustomEvent('wpr-open-settings'))" completionHandler:nil];
}
- (void)hideWindow {
	[self.window orderOut:nil];
	[NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
}
- (void)reload {
	[self.web reload];
}
- (BOOL)windowShouldClose:(NSWindow *)sender {
	// Closing the window keeps the host online in the menu bar.
	[self hideWindow];
	return NO;
}
- (void)windowWillEnterFullScreen:(NSNotification *)notification {
	self.window.contentAspectRatio = NSMakeSize(0, 0);
}
- (void)windowDidEnterFullScreen:(NSNotification *)notification {
	[self pushRefreshHz];
	[self.web evaluateJavaScript:@"window.dispatchEvent(new CustomEvent('wpr-native-fullscreen',{detail:true}))" completionHandler:nil];
}
- (void)windowDidExitFullScreen:(NSNotification *)notification {
	[self pushRefreshHz];
	[self.web evaluateJavaScript:@"window.dispatchEvent(new CustomEvent('wpr-native-fullscreen',{detail:false}))" completionHandler:nil];
	if (self.inSession && self.lastVideoAspect > 0) {
		double ar = self.lastVideoAspect;
		self.lastVideoAspect = 0;
		[self fitWindowToAspectWidth:ar * 1000.0 height:1000.0];
	} else if (!self.inSession && self.hasSavedHomeFrame) {
		[self.window setFrame:self.savedHomeFrame display:YES animate:YES];
		self.hasSavedHomeFrame = NO;
	}
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)flag {
	[self showWindow];
	return YES;
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)app {
	return NO;
}

- (void)fitWindowToAspectWidth:(double)vw height:(double)vh {
	if (!self.window || !self.inSession || vw < 16 || vh < 16) return;
	if ((self.window.styleMask & NSWindowStyleMaskFullScreen) != 0) return;
	double aspect = vw / vh;
	if (aspect < 0.35) aspect = 0.35;
	if (aspect > 3.6) aspect = 3.6;
	// Ignore tiny fluctuations when resolution adjusts within the same aspect ratio.
	if (self.lastVideoAspect > 0 && fabs(aspect - self.lastVideoAspect) / self.lastVideoAspect < 0.015) return;
	self.lastVideoAspect = aspect;

	NSScreen *screen = self.window.screen ?: NSScreen.mainScreen;
	if (!screen) return;
	NSRect vis = screen.visibleFrame;
	NSRect frame = self.window.frame;
	NSRect content = [self.window contentRectForFrameRect:frame];
	CGFloat chromeW = frame.size.width - content.size.width;
	CGFloat chromeH = frame.size.height - content.size.height;

	CGFloat maxW = floor((vis.size.width - chromeW) * 0.94);
	CGFloat maxH = floor((vis.size.height - chromeH) * 0.92);
	if (maxW < 360 || maxH < 220) return;

	// Choose a generous natural size matching the remote screen's exact aspect ratio
	// (eliminates black letterbox bars on ultrawide monitors & portrait phones alike).
	CGFloat targetW = maxW;
	CGFloat targetH = floor(targetW / aspect);
	if (targetH > maxH) {
		targetH = maxH;
		targetW = floor(targetH * aspect);
	}
	if (targetW < 360) targetW = 360;
	if (targetH < 220) targetH = 220;

	CGFloat newW = targetW + chromeW;
	CGFloat newH = targetH + chromeH;
	CGFloat cx = NSMidX(frame);
	CGFloat cy = NSMidY(frame);
	CGFloat newX = floor(cx - newW * 0.5);
	CGFloat newY = floor(cy - newH * 0.5);
	if (newX < vis.origin.x) newX = vis.origin.x;
	if (newY < vis.origin.y) newY = vis.origin.y;
	if (newX + newW > NSMaxX(vis)) newX = floor(NSMaxX(vis) - newW);
	if (newY + newH > NSMaxY(vis)) newY = floor(NSMaxY(vis) - newH);

	// Lock window content aspect ratio while in session so manual corner drags never add black bars.
	self.window.contentAspectRatio = NSMakeSize(vw, vh);
	[self.window setFrame:NSMakeRect(newX, newY, newW, newH) display:YES animate:YES];
}

// ---- messages from the web views
- (void)userContentController:(WKUserContentController *)uc didReceiveScriptMessage:(WKScriptMessage *)message {
	if (![message.body isKindOfClass:NSDictionary.class]) return;
	NSDictionary *m = message.body;
	NSString *t = m[@"t"];
	if ([t isEqual:@"theme"] && message.webView == self.web) {
		NSColor *c = hex_color(m[@"bg"]);
		if (c) {
			self.savedHomeBg = c;
			CGFloat b = c.brightnessComponent;
			NSAppearance *ap = [NSAppearance appearanceNamed:(b < 0.5 ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua)];
			self.savedHomeAppearance = ap;
			if (!self.inSession) {
				self.window.backgroundColor = c;
				self.window.appearance = ap;
			}
		}
	} else if ([t isEqual:@"session"] && message.webView == self.web) {
		BOOL on = [m[@"on"] boolValue];
		if (on == self.inSession) return;
		self.inSession = on;
		[self updatePlaybackActivity];
		self.lastVideoAspect = 0;
		BOOL isFS = (self.window.styleMask & NSWindowStyleMaskFullScreen) != 0;
		if (on) {
			if (!isFS) {
				self.savedHomeFrame = self.window.frame;
				self.hasSavedHomeFrame = YES;
			}
			self.window.minSize = NSMakeSize(360, 220);
			self.window.backgroundColor = [NSColor colorWithSRGBRed:0.06 green:0.06 blue:0.06 alpha:1.0];
			self.window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
			if (@available(macOS 12.0, *)) {
				self.web.underPageBackgroundColor = [NSColor colorWithSRGBRed:0.06 green:0.06 blue:0.06 alpha:1.0];
			}
			[self.web setValue:@YES forKey:@"drawsBackground"];
			[self pushRefreshHz];
		} else {
			self.window.contentAspectRatio = NSMakeSize(0, 0);
			self.window.minSize = NSMakeSize(440, 560);
			[self.web setValue:@NO forKey:@"drawsBackground"];
			if (self.savedHomeBg) self.window.backgroundColor = self.savedHomeBg;
			if (self.savedHomeAppearance) self.window.appearance = self.savedHomeAppearance;
			if (!isFS && self.hasSavedHomeFrame) {
				[self.window setFrame:self.savedHomeFrame display:YES animate:YES];
				self.hasSavedHomeFrame = NO;
			}
		}
	} else if ([t isEqual:@"video-aspect"] && message.webView == self.web) {
		[self fitWindowToAspectWidth:[m[@"w"] doubleValue] height:[m[@"h"] doubleValue]];
	} else if ([t isEqual:@"copy"]) {
		[self copyText:m[@"text"]];
	} else if ([t isEqual:@"open"]) {
		[self.popover performClose:nil];
		if ([m[@"settings"] boolValue]) [self openSettings];
		else [self showWindow];
	} else if ([t isEqual:@"connect"]) {
		[self.popover performClose:nil];
		[self showWindow];
		NSString *ident = [m[@"id"] description];
		NSString *js = [NSString stringWithFormat:@"window.dispatchEvent(new CustomEvent('wpr-quick-connect',{detail:%@}))",
		                                          [NSString stringWithFormat:@"\"%@\"", [[ident componentsSeparatedByCharactersInSet:NSCharacterSet.decimalDigitCharacterSet.invertedSet] componentsJoinedByString:@""]]];
		// The page may still be loading the first time the window opens.
		dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(self.web.loading ? 900 : 50) * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
			[self.web evaluateJavaScript:js completionHandler:nil];
		});
	} else if ([t isEqual:@"quit"]) {
		[NSApp terminate:nil];
	} else if ([t isEqual:@"tray-size"]) {
		CGFloat h = [m[@"h"] doubleValue];
		if (h > 120 && h < 900) self.popover.contentSize = NSMakeSize(340, h);
	}
}

// window.open / target=_blank -> default browser
- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
	if (navigationAction.request.URL) [NSWorkspace.sharedWorkspace openURL:navigationAction.request.URL];
	return nil;
}
- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)action
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
	NSURL *u = action.request.URL;
	if (action.navigationType == WKNavigationTypeLinkActivated && u && ![u.host isEqualToString:@"127.0.0.1"]) {
		[NSWorkspace.sharedWorkspace openURL:u];
		decisionHandler(WKNavigationActionPolicyCancel);
		return;
	}
	decisionHandler(WKNavigationActionPolicyAllow);
}
// JS confirm()/alert() used by the web UI
- (void)webView:(WKWebView *)webView
    runJavaScriptConfirmPanelWithMessage:(NSString *)message
                        initiatedByFrame:(WKFrameInfo *)frame
                       completionHandler:(void (^)(BOOL))completionHandler {
	NSAlert *a = [NSAlert new];
	a.messageText = message;
	[a addButtonWithTitle:@"确定"];
	[a addButtonWithTitle:@"取消"];
	completionHandler([a runModal] == NSAlertFirstButtonReturn);
}
- (void)webView:(WKWebView *)webView
    runJavaScriptAlertPanelWithMessage:(NSString *)message
                      initiatedByFrame:(WKFrameInfo *)frame
                     completionHandler:(void (^)(void))completionHandler {
	NSAlert *a = [NSAlert new];
	a.messageText = message;
	[a runModal];
	completionHandler();
}
// File uploads (file transfer panel)
- (void)webView:(WKWebView *)webView
    runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
              initiatedByFrame:(WKFrameInfo *)frame
             completionHandler:(void (^)(NSArray<NSURL *> *))completionHandler {
	NSOpenPanel *p = [NSOpenPanel openPanel];
	p.allowsMultipleSelection = parameters.allowsMultipleSelection;
	p.canChooseDirectories = NO;
	if (self.window) {
		[p beginSheetModalForWindow:self.window
		          completionHandler:^(NSModalResponse r) {
			          completionHandler(r == NSModalResponseOK ? p.URLs : nil);
		          }];
	} else {
		[p beginWithCompletionHandler:^(NSModalResponse r) {
			completionHandler(r == NSModalResponseOK ? p.URLs : nil);
		}];
	}
}
@end

void wpr_app_run(const char *url, int show) {
	@autoreleasepool {
		[NSApplication sharedApplication];
		NSBundle *bundle = NSBundle.mainBundle;
		NSString *name = [bundle objectForInfoDictionaryKey:@"CFBundleIconFile"];
		if (name.length) {
			NSURL *url = [bundle URLForResource:name.stringByDeletingPathExtension withExtension:@"icns"];
			NSImage *image = url ? [[NSImage alloc] initWithContentsOfURL:url] : nil;
			if (image) { NSApp.applicationIconImage = image; [NSApp.dockTile display]; }
		}
		g_app = [WPRAppDelegate new];
		g_app.url = [NSString stringWithUTF8String:url];
		NSApp.delegate = g_app;
		[g_app buildMenu];
		[g_app buildStatusItem];
		if (show) [g_app showWindow];
		else [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
		[NSApp run];
	}
}

// Menu-bar state: codes for the right-click copy items, icon for online/offline/controlled.
void wpr_app_status(const char *code, const char *pass, int online) {
	NSString *c = [NSString stringWithUTF8String:code ?: ""];
	NSString *p = [NSString stringWithUTF8String:pass ?: ""];
	dispatch_async(dispatch_get_main_queue(), ^{
		if (!g_app) return;
		g_app.codeItem.representedObject = [c stringByReplacingOccurrencesOfString:@" " withString:@""];
		g_app.passItem.representedObject = p;
		g_app.codeItem.title = c.length ? [NSString stringWithFormat:@"复制设备代码  %@", c] : @"复制设备代码";
		g_app.passItem.title = @"复制验证码";
		if (g_app.iconState != 2) {
			int s = online ? 1 : 0;
			if (s != g_app.iconState || !g_app.status.button.image) {
				g_app.iconState = s;
				g_app.status.button.image = pixel_icon(s ? ICON_ONLINE : ICON_OFFLINE);
				g_app.status.button.toolTip = s ? @"Warmpixel Remote · 在线" : @"Warmpixel Remote · 离线";
			}
		}
	});
}

// Being controlled right now: eye icon (a clear privacy indicator).
void wpr_app_sessions(int n, int online) {
	dispatch_async(dispatch_get_main_queue(), ^{
		if (!g_app) return;
		int s = n > 0 ? 2 : (online ? 1 : 0);
		if (s == g_app.iconState) return;
		g_app.iconState = s;
		g_app.status.button.image = pixel_icon(s == 2 ? ICON_LIVE : s == 1 ? ICON_ONLINE : ICON_OFFLINE);
		g_app.status.button.toolTip = s == 2 ? [NSString stringWithFormat:@"Warmpixel Remote · %d 人正在远控本机", n]
		                                     : (s ? @"Warmpixel Remote · 在线" : @"Warmpixel Remote · 离线");
	});
}

void wpr_app_notify(const char *title, const char *body) {
	NSString *t = [NSString stringWithUTF8String:title ?: ""];
	NSString *b = [NSString stringWithUTF8String:body ?: ""];
	dispatch_async(dispatch_get_main_queue(), ^{
		if (!g_app) return;
		// Bring the window forward for connection requests; the page shows the prompt.
		[g_app showWindow];
		NSUserNotification *n = [NSUserNotification new];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
		n.title = t;
		n.informativeText = b;
		[NSUserNotificationCenter.defaultUserNotificationCenter deliverNotification:n];
#pragma clang diagnostic pop
	});
}
