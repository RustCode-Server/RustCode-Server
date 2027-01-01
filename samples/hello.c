/* 运行按钮演示：编译后输出彩色中文与参数 */
#include <stdio.h>

int main(void) {
    printf("\033[32mHello from RustCode-Server Run\033[0m\n");
    printf("中文输出测试：五五五，没有问题。\n");
    for (int i = 1; i <= 3; i++) {
        printf("line %d\n", i);
    }
    return 0;
}
