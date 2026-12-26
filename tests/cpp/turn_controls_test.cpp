#include "turn_controls.h"

#include <iostream>

#define CHECK(expr) do { if (!(expr)) { std::cerr << #expr << " failed at " << __LINE__ << '\n'; return 1; } } while (0)

int main() {
  using namespace civ2::detail;
  CHECK(WaitAtTurnEnd(0x4000));
  CHECK(WaitAtTurnEnd(0x2a7ce0));
  CHECK(!WaitAtTurnEnd(0));
  CHECK(!WaitAtTurnEnd(0x2a3ce0));
  CHECK(!WaitAtTurnEnd(0xbfff));
  const std::vector<UnitCommand> orders{
    {1,"建立要塞(F)","f",true}, {2,"设防(F)","f",false},
    {3,"空降(P)","p",true}, {4,"清除污染(P)","p",true},
    {5,"加入城市(J)","b",true}, {6,"建筑铁路(R)","r",true},
    {7,"开辟农场(I)","i",true}, {8,"变更为草原","m",true},
    {9,"等待(W)","w",true}, {10,"结束本回合(S)","SPACE",true},
    {11,"结束全部回合(N)","Ctrl+N",true}, {12,"睡眠(S)","s",true}
  };
  CHECK(UniqueCommands(orders));
  for (const auto* order : {"fortify","found_city","road","irrigate","mine","end_turn","","fake"})
    CHECK(!EnabledCommand(orders,order));
  CHECK(EnabledCommand(orders,"clean") == 4);
  CHECK(EnabledCommand(orders,"wait") == 9);
  CHECK(EnabledCommand(orders,"skip") == 10);
  CHECK(EnabledCommand(orders,"sleep") == 12);
  auto changed = orders;
  changed[1].enabled = true;
  CHECK(EnabledCommand(changed,"fortify") == 2);
  changed[4].caption = "建立新城市(B)";
  changed[5].caption = "铺设道路(R)";
  changed[6].caption = "开垦灌溉(I)";
  changed[7].caption = "建立矿场(M)";
  CHECK(EnabledCommand(changed,"found_city") == 5);
  CHECK(EnabledCommand(changed,"road") == 6);
  CHECK(EnabledCommand(changed,"irrigate") == 7);
  CHECK(EnabledCommand(changed,"mine") == 8);
  changed[4].shortcut = "i";
  CHECK(!EnabledCommand(changed,"found_city"));
  changed[5].caption += "abc";
  CHECK(!EnabledCommand(changed,"road"));
  changed.push_back({13,"建立矿场(M)","m",false});
  CHECK(!EnabledCommand(changed,"mine"));
  changed.back() = {2,"建立要塞(F)","f",true};
  CHECK(!EnabledCommand(changed,"fortify"));
  CHECK(!UniqueCommands({}));
}
