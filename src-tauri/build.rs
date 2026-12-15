fn main() {
    #[cfg(target_os = "windows")]
    {
        use tauri_build::WindowsAttributes;
        let mut windows = WindowsAttributes::new();
        // MSIX 限制：包内入口 exe 不允许 requireAdministrator 清单（会导致启动失败，
        // 报"不支持该请求"）。改为 asInvoker，由用户在界面主动触发提权（见 lib.rs
        // 的 restart_as_admin）。两条分发路线（普通 exe / MSIX）行为保持一致。
        //
        // supportedOS 声明必须写全（Win10/8.1/8/7 + Vista）。缺了它，Windows 会按
        // 旧版系统对待本程序，启用一系列兼容性 shim：高 DPI 缩放被虚拟化（界面发糊）、
        // 部分窗口消息与 UIPI 行为退化为老语义。这类问题只在 Win10 等"非当前开发机
        // 系统"上暴露，开发机是 Win11 时很难察觉，因此必须在清单里显式声明。
        windows = windows.app_manifest( r#"
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <!-- Windows 10 / 11 -->
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>
      <!-- Windows 8.1 -->
      <supportedOS Id="{1f676c76-80e1-4239-95bb-83d0f6d0da78}"/>
      <!-- Windows 8 -->
      <supportedOS Id="{4a2f28e3-53b9-4441-ba9c-d69d4a4a6e38}"/>
      <!-- Windows 7 -->
      <supportedOS Id="{35138b9a-5d96-4fbd-8e2d-a2440225f93a}"/>
      <!-- Windows Vista -->
      <supportedOS Id="{e2011457-1546-43c5-a5fe-008deee3d3f0}"/>
    </application>
  </compatibility>
</assembly>
        "#);
        tauri_build::try_build(
            tauri_build::Attributes::new().windows_attributes(windows)
        ).expect("Failed to run build script");
    }
    #[cfg(not(target_os = "windows"))]
    {
        tauri_build::build();
    }
}
